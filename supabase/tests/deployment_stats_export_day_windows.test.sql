-- Proof for the import windows that END ON THE SHEET'S DAY (supabase/migrations/20261111100100_stats_import_windows_loans.sql, part 1 of B;
-- docs/brainstorms/2026-11-10-stats-correctness-plan.md PR gamma D3). Run by `supabase test db`.
--   1. grants / pins of the new and replaced functions, v1 untouched
--   2. set_roster_import_export_day(): grants, every refusal, idempotent, allowed on a stale-closed run, the CHECK
--   3. export day one day before the run day: windows end on it, the spread, conservation, the run day awaiting, the next window
--      starts on export + 1, a FILED return and an INFERRED return follow the same window, the section 11 batch counts
--   4. no export day anywhere: v2 returns exactly the rows of v1
--   5. Codex's cross-run schedule (stale close, retry of the same sheet, late reinstating finish): ONE window
--   6. a failed run is adopted by the first successful run; a pending run counts for nothing
--   7. adoption tie-break; two runs on one run day with different ends are two windows that share the run day
--   8. a window that ends before the zero floor is empty and spreads nothing (the sel filters read the window END)
-- Synthetic fixtures only (deterministic uuids); everything rolls back. Timelines use explicit created_at / started_at literals (UTC;
-- Manila = UTC+8) so nothing depends on the wall clock. Keep `plan(n)` in step.
begin;
create extension if not exists pgtap with schema extensions;
select plan(96);

-- ---- fixtures: a guard pool + detachment, helpers, a clean slate ----
insert into public.clients (id, name) values ('e7e7e7e7-0000-4000-8000-0000000000c1', 'pgtap-edw client');
insert into public.detachments (id, name, area, city, client_id, start_date, status, reliever_ratio) values
  ('e7e7e7e7-0000-4000-8000-0000000000b1', 'pgtap-edw detachment', 'NCR', 'Pgtap City', 'e7e7e7e7-0000-4000-8000-0000000000c1', '2025-01-01', 'operational', '4:1');
create function pg_temp.g(n int) returns uuid language sql as $f$ select ('e7e7e7e7-0000-4000-8000-0000000002' || lpad(n::text, 2, '0'))::uuid $f$;
create function pg_temp.m(n int) returns uuid language sql as $f$ select ('e7e7e7e7-0000-4000-8000-0000000003' || lpad(n::text, 2, '0'))::uuid $f$;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.g(n), 'guard', 'on_duty', 'e7e7e7e7-0000-4000-8000-0000000000b1', 'pgtap', 'edw' || n from generate_series(1, 12) n;

-- Every fixture writes its guard_movement_audit entries itself or needs none: the trigger would stamp now() on all of them.
alter table public.guard_movement_reports disable trigger trg_guard_movement_audit;

-- back to an empty import world (statements only touch what the import itself writes)
create function pg_temp.reset() returns void language sql as $f$
  delete from public.employees_status_audit;
  delete from public.guard_movement_reports where submitted_by = '00000000-0000-0000-0000-0000000005a5';
  delete from public.roster_import_movements;
  delete from public.roster_import_runs;
  delete from public.deployment_stat_import_state;
$f$;
-- an import out-movement (system actor + prefix): the recorder trigger links it to the run whose span contains created_at
create function pg_temp.imp(n int, guard int, mtype text, created timestamptz) returns void language sql as $f$
  insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, reviewed_at, prior_status, notes, created_at)
  values (pg_temp.m(n), pg_temp.g(guard), 'e7e7e7e7-0000-4000-8000-0000000000b1', mtype, (created at time zone 'Asia/Manila')::date, 'acknowledged',
          '00000000-0000-0000-0000-0000000005a5', created, 'on_duty', 'Auto-filed by roster reseed — fixture ' || n, created)
$f$;
-- the state row of a day, as one string
create function pg_temp.st(d date) returns text language sql as $f$
  select s.awaiting::text || ' start=' || coalesce(s.window_start::text, '-') || ' end=' || coalesce(s.window_end::text, '-')
         || ' run=' || coalesce(s.run_day::text, '-') || ' first=' || coalesce(s.first_run_day::text, '-')
         || ' ev=' || coalesce(s.batch_events::text, '-') || ' ret=' || coalesce(s.batch_returns::text, '-')
    from public.deployment_stat_import_state s where s.day = d
$f$;
-- the spread of one event, as one string: first day, last day, rows, units, run end, units per day
create function pg_temp.sp(mid uuid) returns text language sql as $f$
  select min(stat_day)::text || ' ' || max(stat_day)::text || ' ' || count(*) || ' ' || sum(units) || ' ' || min(import_run_day)::text
         || ' ' || string_agg(units::text, ',' order by stat_day)
    from public._deployment_stat_event_rows(null, null) where movement_id = mid and event_source = 'import'
$f$;
-- every distinct window end, with its start
create function pg_temp.wins() returns text language sql as $f$
  select string_agg(window_end::text || ':' || window_start::text, ' ' order by window_end)
    from (select distinct window_end, window_start from public._deployment_stat_import_windows_v2()) x
$f$;
select pg_temp.reset();

-- ============================================================================================================
-- 1. grants and pins; v1 is untouched
-- ============================================================================================================
select ok(bool_and(has_function_privilege('service_role', f, 'EXECUTE')), 'service_role can run the new and replaced functions')
  from unnest(array['public._import_run_window_key(bigint)', 'public._deployment_stat_import_windows_v2()', 'public.set_roster_import_export_day(bigint,date)',
                    'public._deployment_stat_event_rows(date,date)', 'public.compute_deployment_stats(date)']) f;
select ok(not bool_or(has_function_privilege('authenticated', f, 'EXECUTE') or has_function_privilege('anon', f, 'EXECUTE')), 'neither authenticated nor anon can run any of them')
  from unnest(array['public._import_run_window_key(bigint)', 'public._deployment_stat_import_windows_v2()', 'public.set_roster_import_export_day(bigint,date)',
                    'public._deployment_stat_event_rows(date,date)', 'public.compute_deployment_stats(date)']) f;
select is((select count(*)::int from pg_proc p, aclexplode(p.proacl) x
            where x.grantee = 0 and p.oid in ('public._import_run_window_key(bigint)'::regprocedure, 'public._deployment_stat_import_windows_v2()'::regprocedure,
                  'public.set_roster_import_export_day(bigint,date)'::regprocedure, 'public._deployment_stat_event_rows(date,date)'::regprocedure,
                  'public.compute_deployment_stats(date)'::regprocedure)), 0, 'PUBLIC holds no EXECUTE on any of them');
select is((select prosecdef::text || ' ' || proconfig::text from pg_proc where oid = 'public.set_roster_import_export_day(bigint,date)'::regprocedure),
  'true {search_path=public}', 'the setter is SECURITY DEFINER with a pinned search_path');
select is((select prosecdef::text || ' ' || proconfig::text || ' ' || proacl::text from pg_proc where oid = 'public.compute_deployment_stats(date)'::regprocedure),
  'true {search_path=public,lock_timeout=5s} {postgres=X/postgres,service_role=X/postgres}', 'compute keeps SECURITY DEFINER, its ACL and search_path, and gained lock_timeout = 5s');
select is((select bool_and(not prosecdef and provolatile = 's' and proconfig = array['search_path=public'])::text
             from pg_proc where oid in ('public._import_run_window_key(bigint)'::regprocedure, 'public._deployment_stat_import_windows_v2()'::regprocedure,
                                        'public._deployment_stat_event_rows(date,date)'::regprocedure)),
  'true', 'the key, v2 and the event expansion are STABLE INVOKER with a pinned search_path');
select is((select md5(prosrc) from pg_proc where oid = 'public._deployment_stat_import_windows()'::regprocedure), 'd0d749ae01125ef8e40963b961c5584e',
  'v1 _deployment_stat_import_windows() is byte-identical to its 20261105120000 body');
select is((select count(*)::int from pg_proc where proname in ('begin_roster_import_run', 'finish_roster_import_run', 'touch_roster_import_run') and pronamespace = 'public'::regnamespace), 3,
  'begin / finish / touch keep their one signature each (no new overload)');
select ok((select prosrc from pg_proc where oid = 'public.compute_deployment_stats(date)'::regprocedure) like '%pg_advisory_xact_lock(hashtextextended(''compute_deployment_stats:'' || p_date, 0))%',
  'compute takes the per-day advisory lock');
select ok((select prosrc from pg_proc where oid = 'public._deployment_stat_event_rows(date,date)'::regprocedure) not like '%FROM public._deployment_stat_import_windows()%',
  'the event expansion no longer reads v1');

-- ============================================================================================================
-- 2. set_roster_import_export_day()
-- ============================================================================================================
insert into public.roster_import_runs (run_id, run_day, started_at, finished_at) overriding system value values
  (930001, '2026-10-05', '2026-10-05 01:00+00', '2026-10-05 02:00+00');                         -- finished ok: window end 5 Oct
insert into public.roster_import_runs (run_id, run_day, started_at) overriding system value values
  (930002, '2026-10-12', '2026-10-12 01:00+00');                                                 -- open
insert into public.roster_import_runs (run_id, run_day, started_at, finished_at, ok, closed_stale) overriding system value values
  (930003, '2026-10-12', '2026-10-12 03:00+00', '2026-10-12 04:00+00', false, true);            -- closed as stale

select throws_ok($$ select public.set_roster_import_export_day(930099, '2026-10-11') $$, 'P0002', null, 'an unknown run raises no_data_found');
select throws_ok($$ select public.set_roster_import_export_day(930001, '2026-10-04') $$, '22023', null, 'a run that already finished ok is refused');
select throws_ok($$ select public.set_roster_import_export_day(930002, null) $$, '22023', null, 'a NULL day is refused');
select throws_ok($$ select public.set_roster_import_export_day(930002, '2026-10-13') $$, '22023', null, 'a day after the run day is refused');
select throws_ok($$ select public.set_roster_import_export_day(930002, '2026-09-27') $$, '22023', null, 'a day more than 14 days before the run day is refused');
select throws_ok($$ select public.set_roster_import_export_day(930002, '2026-10-04') $$, '22023', null, 'a day older than the latest finished-ok window end is refused (typo guard)');
select is((select covered_through from public.roster_import_runs where run_id = 930002), null, 'a refused call writes nothing');
-- R1-B1: a finish_roster_import_run racing the setter on the same run cannot be reproduced inside one pgTAP transaction, so the proof is the
-- lock order itself: the run is read FOR UPDATE (the finish either commits first and the setter then refuses, or waits for the setter), the
-- UPDATE repeats the settled test, and the lock-free typo guard over OTHER runs takes no lock.
select ok((select prosrc from pg_proc where oid = 'public.set_roster_import_export_day(bigint,date)'::regprocedure) ~ 'WHERE r\.run_id = p_run_id\s+FOR UPDATE;',
  'the setter reads the run FOR UPDATE before it checks it');
select ok((select prosrc from pg_proc where oid = 'public.set_roster_import_export_day(bigint,date)'::regprocedure) ~ 'UPDATE public\.roster_import_runs SET covered_through = p_export_day WHERE run_id = p_run_id AND NOT \(ok AND finished_at IS NOT NULL\);',
  'the setter''s UPDATE itself refuses a settled run');
select ok((select prosrc from pg_proc where oid = 'public.set_roster_import_export_day(bigint,date)'::regprocedure) !~ 'o\.run_id <> p_run_id[^;]*FOR UPDATE',
  'the typo guard over the other runs stays lock-free');
select is((select covered_through from public.roster_import_runs where run_id = 930001), null, 'the refused settled run keeps its covered_through (still NULL)');
select lives_ok($$ select public.set_roster_import_export_day(930002, '2026-10-05') $$, 'a day equal to an existing window end is allowed (the same sheet again)');
select is((select covered_through from public.roster_import_runs where run_id = 930002), '2026-10-05'::date, 'the export day is recorded');
select lives_ok($$ select public.set_roster_import_export_day(930002, '2026-10-05') $$, 'the same call twice is idempotent');
select lives_ok($$ select public.set_roster_import_export_day(930002, '2026-10-11') $$, 'a later day replaces it while the run is open');
select is((select covered_through from public.roster_import_runs where run_id = 930002), '2026-10-11'::date, 'the replacement is recorded');
select lives_ok($$ select public.set_roster_import_export_day(930003, '2026-10-11') $$, 'a stale-closed run accepts an export day (the retry records its sheet before the reinstating finish)');
select is((select ok::text || ' ' || closed_stale::text || ' ' || covered_through::text from public.roster_import_runs where run_id = 930003), 'false true 2026-10-11', 'the call leaves the outcome fields alone');
select throws_ok($$ update public.roster_import_runs set covered_through = '2026-10-13' where run_id = 930002 $$, '23514', null, 'the CHECK refuses a covered_through after the run day');
select is((select public._import_run_window_key(930001)), '2026-10-05'::date, 'key of a finished-ok run without an export day = its run day');
select is((select public._import_run_window_key(930099)), null, 'key of an unknown run is NULL');
select is((select public._import_run_window_key(930002)), null, 'key of an open run with no successful run on or after it (the finished-ok run is BEFORE it) is NULL: pending');

-- ============================================================================================================
-- 3. export day before the run day
-- ============================================================================================================
select pg_temp.reset();
-- R1 7 Oct (no export day), R2 14 Oct (sheet exported 13 Oct), R3 21 Oct (sheet exported 20 Oct)
insert into public.roster_import_runs (run_id, run_day, started_at, finished_at) overriding system value values
  (930011, '2026-10-07', '2026-10-07 01:00+00', '2026-10-07 02:00+00');
-- the runner records the export day right after begin, while the run is open; the finish comes last
insert into public.roster_import_runs (run_id, run_day, started_at) overriding system value values
  (930012, '2026-10-14', '2026-10-14 01:00+00'),
  (930013, '2026-10-21', '2026-10-21 01:00+00');
select public.set_roster_import_export_day(930012, '2026-10-13');
select public.set_roster_import_export_day(930013, '2026-10-20');
update public.roster_import_runs set finished_at = started_at + interval '1 hour' where run_id in (930012, 930013);
select pg_temp.imp(10, 5, 'on_sick_leave',       '2026-10-07 01:30+00');   -- R1
select pg_temp.imp(11, 1, 'suspended',           '2026-10-14 01:30+00');   -- R2
select pg_temp.imp(13, 3, 'under_investigation', '2026-10-21 01:30+00');   -- R3
-- a FILED return in R2 (guard 2 off sick leave at 09:20 Manila on the 14th) and an INFERRED return (guard 4, nobody filed it)
insert into public.employees_status_audit (employee_id, old_status, new_status, changed_by, changed_at) values
  (pg_temp.g(2), 'on_sick_leave', 'on_duty', null, '2026-10-14 01:20+00'),
  (pg_temp.g(4), 'on_sick_leave', 'on_duty', null, '2026-10-14 01:25+00');
select set_config('eaglewatch.return_audit_id', (select id::text from public.employees_status_audit where employee_id = pg_temp.g(2)), true);
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, reviewed_at, prior_status, notes, created_at)
values (pg_temp.m(12), pg_temp.g(2), 'e7e7e7e7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-10-14', 'deployed', '00000000-0000-0000-0000-0000000005a5',
        '2026-10-14 01:20+00', 'on_sick_leave', 'Auto-filed by roster reseed — fixture return', '2026-10-14 01:20+00');
select is((select count(*)::int from public.roster_import_movements), 4, 'fixture check: the recorder linked the 4 import movements');
select is((select count(*)::int from public.roster_import_movements where status_audit_id is not null), 1, 'fixture check: one of them is a filed return');

select is(pg_temp.wins(), '2026-10-07:2026-10-01 2026-10-13:2026-10-08 2026-10-20:2026-10-14',
  'windows end on the export day and the next one starts the day after it; the linked provenance rows add no window of their own on the run day');
select is((select run_day::text || ' ' || first_run_day::text from public._deployment_stat_import_windows_v2() where window_end = '2026-10-13' limit 1), '2026-10-14 2026-10-14',
  'the window keeps the run day it was imported on');
select is((select count(*)::int from public._deployment_stat_import_windows_v2() where window_start > window_end), 0, 'no window starts after it ends');
select is(pg_temp.sp(pg_temp.m(11)), '2026-10-08 2026-10-13 6 10000 2026-10-13 1667,1667,1667,1667,1666,1666',
  'the R2 out-movement is spread over 8-13 Oct (the export day), 10000 units, import_run_day = the window end');
select is(pg_temp.sp(pg_temp.m(13)), '2026-10-14 2026-10-20 7 10000 2026-10-20 1429,1429,1429,1429,1428,1428,1428',
  'the R3 out-movement is spread over 14-20 Oct: the window starts the day after the previous export day');
select is(pg_temp.sp(pg_temp.m(10)), '2026-10-01 2026-10-07 7 10000 2026-10-07 1429,1429,1429,1429,1428,1428,1428', 'a run without an export day keeps ending on its run day');
select is(pg_temp.sp(pg_temp.m(12)), '2026-10-08 2026-10-13 6 10000 2026-10-13 1667,1667,1667,1667,1666,1666', 'the FILED return of R2 is placed in the same window');
select is((select count(distinct event_key)::int from public._deployment_stat_event_rows(null, null) where estimated), 5, '5 estimated events: 3 out-movements, 1 filed and 1 inferred return');
select is((select count(*)::int from (select event_key from public._deployment_stat_event_rows(null, null) where estimated group by event_key having sum(units) <> 10000) x), 0,
  'conservation: every estimated event sums to exactly 10000 units');
select is((select min(stat_day)::text || ' ' || max(stat_day)::text || ' ' || count(*) from public._deployment_stat_event_rows(null, null) where event_key like 'r:%' and estimated),
  '2026-10-08 2026-10-13 6', 'the INFERRED return of R2 is spread over the same 8-13 Oct window');
select is((select count(*)::int from public._deployment_stat_event_rows(null, null) where estimated and stat_day = '2026-10-14' and import_run_day <> '2026-10-20'), 0,
  'nothing of R2 lands on its run day, the 14th: that day belongs to the next window');

do $$ begin
  perform public.compute_deployment_stats(d::date) from generate_series('2026-10-07'::date, '2026-10-21'::date, '1 day') d;
end $$;
select is(pg_temp.st('2026-10-10'), 'false start=2026-10-08 end=2026-10-13 run=2026-10-14 first=2026-10-14 ev=1 ret=2',
  'state row, window 8-13 Oct: end, run day, batch counts (1 out-movement, 2 returns: filed + inferred) read the window END, not the run day');
select is(pg_temp.st('2026-10-13'), 'false start=2026-10-08 end=2026-10-13 run=2026-10-14 first=2026-10-14 ev=1 ret=2', 'the export day itself is covered by R2');
select is(pg_temp.st('2026-10-14'), 'false start=2026-10-14 end=2026-10-20 run=2026-10-21 first=2026-10-21 ev=1 ret=0', 'R2''s run day belongs to the next window (14-20 Oct)');
select is(pg_temp.st('2026-10-20'), 'false start=2026-10-14 end=2026-10-20 run=2026-10-21 first=2026-10-21 ev=1 ret=0', 'the last covered day is the export day of R3');
select is(pg_temp.st('2026-10-21'), 'true start=- end=- run=- first=- ev=- ret=-', 'the run day of the newest run is awaiting: the sheet cannot know it');
select is(pg_temp.st('2026-10-07'), 'false start=2026-10-01 end=2026-10-07 run=2026-10-07 first=2026-10-07 ev=1 ret=0', 'a window without an export day reads as before');
select is((select round(sum(value), 4)::text || ' ' || round(sum(estimated), 4)::text from public.deployment_stat_daily
            where source = 'app' and metric_key = 'suspension' and day between '2026-10-08' and '2026-10-13'), '1.0000 1.0000',
  'the suspension (one event) counts exactly once over its window, all of it estimated');
select is((select count(*)::int from public.deployment_stat_daily where source = 'app' and metric_key = 'suspension' and dim = 'total' and day = '2026-10-14' and value <> 0), 0,
  'the suspension does not reach the 14th');
select is((select count(*)::int from pg_locks l where l.locktype = 'advisory' and l.pid = pg_backend_pid()
            and ((l.classid::text::bigint << 32) | l.objid::text::bigint) = hashtextextended('compute_deployment_stats:2026-10-10', 0)), 1,
  'compute took the advisory lock keyed by the day (held to the end of the transaction)');

-- ============================================================================================================
-- 4. no export day anywhere: v2 = v1
-- ============================================================================================================
select pg_temp.reset();
insert into public.roster_import_runs (run_id, run_day, started_at, finished_at, ok) overriding system value values
  (930021, '2026-10-14', '2026-10-14 01:00+00', '2026-10-14 02:00+00', true),
  (930022, '2026-10-21', '2026-10-21 01:00+00', '2026-10-21 02:00+00', true),
  (930023, '2026-10-25', '2026-10-25 01:00+00', '2026-10-25 02:00+00', false),     -- failed: adopted by the 3 Nov run
  (930024, '2026-11-03', '2026-11-03 01:00+00', '2026-11-03 02:00+00', true);
select pg_temp.imp(21, 1, 'suspended',           '2026-10-14 01:30+00');
select pg_temp.imp(22, 2, 'on_sick_leave',       '2026-10-21 01:30+00');
select pg_temp.imp(23, 3, 'under_investigation', '2026-10-25 01:30+00');            -- the failed run's work
select pg_temp.imp(24, 4, 'suspended',           '2026-11-03 01:30+00');
select pg_temp.imp(25, 5, 'on_emergency_leave',  '2026-10-28 03:00+00');            -- no run covers it: its own run day
select is((select count(*)::int from public.roster_import_movements where run_id is null), 1, 'fixture check: only the 28 Oct movement has no run record');
select is((select count(*)::int from ((select run_day, window_start, span_start, span_end from public._deployment_stat_import_windows()
                                       except select window_end, window_start, span_start, span_end from public._deployment_stat_import_windows_v2())
                                      union all
                                      (select window_end, window_start, span_start, span_end from public._deployment_stat_import_windows_v2()
                                       except select run_day, window_start, span_start, span_end from public._deployment_stat_import_windows())) x), 0,
  'with no export day v2 returns exactly the rows of v1 (run day, window start, spans), the failed run''s span included');
select is((select count(*)::int from public._deployment_stat_import_windows()), 5, 'fixture check: 5 window-span rows (4 runs + the implicit 28 Oct span)');
select is((select count(*)::int from public._deployment_stat_import_windows_v2() where window_end <> run_day or window_end <> first_run_day), 0,
  'with no export day the end, run day and first run day coincide on every row');
select is(pg_temp.wins(), '2026-10-14:2026-10-08 2026-10-21:2026-10-15 2026-10-28:2026-10-22 2026-11-03:2026-10-29', 'four windows, each starting the day after the previous end');
select is(pg_temp.sp(pg_temp.m(23)), '2026-10-29 2026-11-03 6 10000 2026-11-03 1667,1667,1667,1667,1666,1666', 'the failed run''s movement is counted by the 3 Nov window (as before)');
select is(pg_temp.sp(pg_temp.m(25)), '2026-10-22 2026-10-28 7 10000 2026-10-28 1429,1429,1429,1429,1428,1428,1428', 'the unlinked movement keeps its own run day 28 Oct');
select is((select count(*)::int from (select event_key from public._deployment_stat_event_rows(null, null) where estimated group by event_key having sum(units) <> 10000) x), 0,
  'every estimated event sums to 10000 units');

-- ============================================================================================================
-- 5. Codex's schedule: 4 Nov run (sheet of 3 Nov) closed as stale, 5 Nov retry (same sheet) ok, then the late reinstating finish
-- ============================================================================================================
select pg_temp.reset();
insert into public.roster_import_runs (run_id, run_day, started_at, finished_at) overriding system value values
  (930031, '2026-10-27', '2026-10-27 01:00+00', '2026-10-27 02:00+00');                                     -- the previous import
insert into public.roster_import_runs (run_id, run_day, started_at, finished_at, ok, closed_stale, last_activity_at) overriding system value values
  (930032, '2026-11-04', '2026-11-04 01:00+00', '2026-11-04 02:00+00', false, true, '2026-11-04 02:00+00'),   -- stale-closed
  (930033, '2026-11-05', '2026-11-05 01:00+00', null,                    true,  false, null);                   -- the retry, still open
select public.set_roster_import_export_day(930032, '2026-11-03');
select public.set_roster_import_export_day(930033, '2026-11-03');
update public.roster_import_runs set finished_at = '2026-11-05 02:00+00' where run_id = 930033;
select pg_temp.imp(31, 1, 'suspended',           '2026-11-04 01:30+00');   -- filed by the stale-closed run
select pg_temp.imp(32, 2, 'under_investigation', '2026-11-05 01:30+00');   -- filed by the retry
insert into public.employees_status_audit (employee_id, old_status, new_status, changed_by, changed_at) values
  (pg_temp.g(3), 'on_sick_leave', 'on_duty', null, '2026-11-05 01:20+00');                                  -- an inferred return in the retry's span
select is((select public._import_run_window_key(930032)), '2026-11-03'::date, 'the stale-closed run counts for its adopter''s window (3 Nov)');
select is((select public._import_run_window_key(930033)), '2026-11-03'::date, 'the retry''s window is 3 Nov');
select is(pg_temp.wins(), '2026-10-27:2026-10-21 2026-11-03:2026-10-28', 'ONE window for the 4 and 5 Nov runs: 28 Oct - 3 Nov');
select is((select run_day::text || ' ' || first_run_day::text from public._deployment_stat_import_windows_v2() where window_end = '2026-11-03' limit 1), '2026-11-05 2026-11-05',
  'while the 4 Nov run is unsettled the window is carried by the 5 Nov run alone');
select is((select count(*)::int from public._deployment_stat_import_windows_v2() where window_start > window_end), 0, 'no window starts after it ends (the Rev 1 shape produced an empty 4 Nov - 3 Nov window)');
select is(pg_temp.sp(pg_temp.m(31)), '2026-10-28 2026-11-03 7 10000 2026-11-03 1429,1429,1429,1429,1428,1428,1428', 'the stale-closed run''s movement is counted once, over 28 Oct - 3 Nov');
select is(pg_temp.sp(pg_temp.m(32)), '2026-10-28 2026-11-03 7 10000 2026-11-03 1429,1429,1429,1429,1428,1428,1428', 'the retry''s movement is counted once, over the same window');
-- the late reinstating finish of the 4 Nov run
select public.finish_roster_import_run(930032, true);
select is((select ok::text || ' ' || closed_stale::text from public.roster_import_runs where run_id = 930032), 'true false', 'fixture check: the finish reinstated the 4 Nov run');
select is(pg_temp.wins(), '2026-10-27:2026-10-21 2026-11-03:2026-10-28', 'reinstated: still ONE window');
select is((select run_day::text || ' ' || first_run_day::text from public._deployment_stat_import_windows_v2() where window_end = '2026-11-03' limit 1), '2026-11-05 2026-11-04',
  'several run days under one end: one window, first_run_day 4 Nov < run_day 5 Nov');
select is((select count(*)::int from public._deployment_stat_import_windows_v2() where window_start > window_end), 0, 'still no window starts after it ends');
select is((select count(distinct event_key)::int from public._deployment_stat_event_rows(null, null) where estimated), 3, '3 estimated events (2 out-movements + the inferred return), each once');
select is((select count(*)::int from (select event_key from public._deployment_stat_event_rows(null, null) where estimated group by event_key having sum(units) <> 10000 or count(*) <> 7) x), 0,
  'every event is counted exactly once: 7 rows summing to 10000');
do $$ begin
  perform public.compute_deployment_stats(d::date) from generate_series('2026-10-28'::date, '2026-11-06'::date, '1 day') d;
end $$;
select is(pg_temp.st('2026-11-01'), 'false start=2026-10-28 end=2026-11-03 run=2026-11-05 first=2026-11-04 ev=2 ret=1',
  'state row of a merged window: end 3 Nov, run days 4-5 Nov, batch counts cover the work of BOTH runs');
select is(pg_temp.st('2026-11-04'), 'true start=- end=- run=- first=- ev=- ret=-', 'the 4 and 5 Nov run days are awaiting: the sheet ends on the 3rd');
select is(pg_temp.st('2026-11-03'), 'false start=2026-10-28 end=2026-11-03 run=2026-11-05 first=2026-11-04 ev=2 ret=1', 'the sheet''s day is covered');

-- ============================================================================================================
-- 6. a failed run is adopted by the first successful run; a pending run counts for nothing
-- ============================================================================================================
select pg_temp.reset();
insert into public.roster_import_runs (run_id, run_day, started_at, finished_at, ok) overriding system value values
  (930041, '2026-11-02', '2026-11-02 01:00+00', '2026-11-02 02:00+00', false),       -- failed
  (930042, '2026-11-03', '2026-11-03 01:00+00', '2026-11-03 02:00+00', true);        -- the retry
insert into public.roster_import_runs (run_id, run_day, started_at) overriding system value values
  (930043, '2026-11-09', '2026-11-09 01:00+00');                                      -- open, no successful run after it
select pg_temp.imp(41, 1, 'suspended', '2026-11-02 01:30+00');                       -- the failed run's work
select pg_temp.imp(42, 2, 'suspended', '2026-11-09 01:30+00');                       -- the open run's work
select is((select public._import_run_window_key(930041)), '2026-11-03'::date, 'a failed run''s key is the first successful run''s end');
select is((select public._import_run_window_key(930043)), null, 'an open run with no successful run after it has no key (pending)');
select is(pg_temp.wins(), '2026-11-03:2026-10-28', 'one window; the open run is not a boundary');
select is(pg_temp.sp(pg_temp.m(41)), '2026-10-28 2026-11-03 7 10000 2026-11-03 1429,1429,1429,1429,1428,1428,1428', 'the failed run''s work is counted by the retry''s window');
select is((select count(*)::int from public._deployment_stat_event_rows(null, null) where movement_id = pg_temp.m(42)), 0, 'the open run''s work is pending: counted by nothing yet');

-- ============================================================================================================
-- 7. adoption tie-break; two runs on one run day with different ends are two windows that share the run day
-- ============================================================================================================
select pg_temp.reset();
insert into public.roster_import_runs (run_id, run_day, started_at, finished_at, ok, covered_through) overriding system value values
  (930051, '2026-10-27', '2026-10-27 01:00+00', '2026-10-27 02:00+00', true,  null),
  (930052, '2026-11-04', '2026-11-04 01:00+00', '2026-11-04 02:00+00', false, null),             -- failed: both runs below are on or after it
  (930053, '2026-11-05', '2026-11-05 01:00+00', '2026-11-05 02:00+00', true,  '2026-11-04'),     -- same run day, the LATER end
  (930054, '2026-11-05', '2026-11-05 03:00+00', '2026-11-05 04:00+00', true,  '2026-11-03');     -- same run day, the SMALLER end (the adopter)
select pg_temp.imp(51, 1, 'suspended', '2026-11-04 01:30+00');   -- the failed run's work
select pg_temp.imp(52, 2, 'suspended', '2026-11-05 01:30+00');   -- run 930053
select pg_temp.imp(53, 3, 'suspended', '2026-11-05 03:30+00');   -- run 930054
select is((select public._import_run_window_key(930052)), '2026-11-03'::date, 'tie-break: the failed run is adopted by the successful run with the smaller end');
select is(pg_temp.wins(), '2026-10-27:2026-10-21 2026-11-03:2026-10-28 2026-11-04:2026-11-04', 'two windows: the schedule is strictly increasing by end');
select is((select count(*)::int from public._deployment_stat_import_windows_v2() where window_end in ('2026-11-03', '2026-11-04') and run_day = '2026-11-05' and first_run_day = '2026-11-05'),
  (select count(*)::int from public._deployment_stat_import_windows_v2() where window_end in ('2026-11-03', '2026-11-04')), 'both windows share the run day 5 Nov');
select is((select count(distinct window_end)::int from public._deployment_stat_import_windows_v2() where run_day = '2026-11-05'), 2, 'one run day, two window ends');
select is(pg_temp.sp(pg_temp.m(51)), '2026-10-28 2026-11-03 7 10000 2026-11-03 1429,1429,1429,1429,1428,1428,1428', 'the event expansion agrees: the failed run''s work is in the smaller-end window');
select is(pg_temp.sp(pg_temp.m(53)), '2026-10-28 2026-11-03 7 10000 2026-11-03 1429,1429,1429,1429,1428,1428,1428', 'the smaller-end run''s own work is in its window');
select is(pg_temp.sp(pg_temp.m(52)), '2026-11-04 2026-11-04 1 10000 2026-11-04 10000', 'the later-end run''s work is in the one-day window 4 Nov');
select is((select count(*)::int from public._deployment_stat_import_windows_v2() where window_start > window_end), 0, 'no window starts after it ends');

-- ============================================================================================================
-- 8. a window that ENDS BEFORE the zero floor (export day 10 Aug, run day 14 Aug, floor 13 Aug): window_start = floor > window_end, so the
--    window is EMPTY and the event expansion must produce NOTHING for it. The sel filters read the window END (window_start <= window_end);
--    read against the run day (14 Aug) the empty window would be selected and the inferred return would be spread onto its end day
--    (from_day is clamped to window_end), a pre-floor day. Closes the gap that the run-day mutant of sel was not detected.
-- ============================================================================================================
select pg_temp.reset();
insert into public.roster_import_runs (run_id, run_day, started_at) overriding system value values (930061, '2026-08-14', '2026-08-14 01:00+00');
select public.set_roster_import_export_day(930061, '2026-08-10');
update public.roster_import_runs set finished_at = started_at + interval '1 hour' where run_id = 930061;
select pg_temp.imp(61, 6, 'suspended', '2026-08-14 01:30+00');                                              -- an out-movement of the run
insert into public.employees_status_audit (employee_id, old_status, new_status, changed_by, changed_at) values
  (pg_temp.g(7), 'on_sick_leave', 'on_duty', null, '2026-08-14 01:20+00');                                  -- an inferred return in its span
select is(pg_temp.wins(), '2026-08-10:2026-08-13', 'fixture check: the one window ends 10 Aug and starts at the floor, 13 Aug (empty)');
select is((select count(*)::int from public._deployment_stat_import_windows_v2() where window_start > window_end), 1, 'fixture check: v2 does return the empty window (sel is what drops it)');
select is((select count(*)::int from public._deployment_stat_event_rows(null, null) where event_source = 'import'), 0, 'an empty window spreads nothing: no import event rows (unbounded call)');
select is((select count(*)::int from public._deployment_stat_event_rows('2026-08-10', '2026-08-14') where event_source = 'import'), 0, 'an empty window spreads nothing: no import event rows (ranged call)');
select is((select count(*)::int from public._deployment_stat_event_rows('2026-08-14', '2026-08-14') where event_source = 'import'), 0, 'an empty window spreads nothing: no import event rows (the run day alone)');

select * from finish();
rollback;
