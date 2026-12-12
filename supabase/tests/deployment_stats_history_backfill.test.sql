-- Proof for public._backfill_import_export_days(jsonb) (supabase/migrations/20261111100100_stats_import_windows_loans.sql section 6b; the call
-- lives in 20261111100200_stats_import_history.sql; docs/brainstorms/2026-11-10-stats-correctness-plan.md PR gamma D4). Run by `supabase test db`.
--   1. grants / pins: service_role only, SECURITY DEFINER, search_path pinned
--   2. all tuples match: covered_through set exactly on the listed ids (backfill rows and a runner row), the count returned, the window key moves
--   3. every refusal: partial match, source / run day mismatch, not finished ok, already set, export day after the run day, export day not after the
--      previous run's end (also a run set earlier in the same call), malformed input; a refused call changes nothing
--   4. none of the run ids exist: returns 0 and changes nothing (the off-prod replay; the NOTICE is `matched 0 of N`)
-- Synthetic fixtures only (the audited ids 2, 3, 4 and 10 with made-up timestamps); everything rolls back. Keep `plan(n)` in step.
begin;
create extension if not exists pgtap with schema extensions;
select plan(36);

-- the production shape the migration targets: runs 2, 3, 4 (backfill) and 10 (runner); 3 and 4 ran a day after their sheet
create function pg_temp.seed() returns void language sql as $f$
  delete from public.roster_import_movements;
  delete from public.roster_import_runs;
  insert into public.roster_import_runs (run_id, run_day, started_at, finished_at, source) overriding system value values
    (2,  '2026-08-25', '2026-08-24 17:00+00', '2026-08-24 18:00+00', 'backfill'),
    (3,  '2026-09-02', '2026-09-01 17:00+00', '2026-09-01 18:00+00', 'backfill'),
    (4,  '2026-09-08', '2026-09-07 17:00+00', '2026-09-07 18:00+00', 'backfill'),
    (10, '2026-11-05', '2026-11-05 01:00+00', '2026-11-05 02:00+00', 'runner');
$f$;
create function pg_temp.cov() returns text language sql as $f$
  select coalesce(string_agg(run_id || '=' || coalesce(covered_through::text, '-'), ' ' order by run_id), 'none') from public.roster_import_runs
$f$;
select pg_temp.seed();

-- ============================================================================================================
-- 1. grants and pins
-- ============================================================================================================
select ok(has_function_privilege('service_role', 'public._backfill_import_export_days(jsonb)', 'EXECUTE'), 'service_role can run it');
select ok(not has_function_privilege('authenticated', 'public._backfill_import_export_days(jsonb)', 'EXECUTE'), 'authenticated cannot');
select ok(not has_function_privilege('anon', 'public._backfill_import_export_days(jsonb)', 'EXECUTE'), 'anon cannot');
select is((select count(*)::int from pg_proc p, aclexplode(p.proacl) x
            where x.grantee = 0 and p.oid = 'public._backfill_import_export_days(jsonb)'::regprocedure), 0, 'PUBLIC holds no EXECUTE');
select is((select prosecdef::text || ' ' || proconfig::text from pg_proc where oid = 'public._backfill_import_export_days(jsonb)'::regprocedure),
  'true {search_path=public}', 'SECURITY DEFINER with a pinned search_path');

-- ============================================================================================================
-- 2. every tuple matches
-- ============================================================================================================
select is(public._backfill_import_export_days('[
    {"run_id": 3, "expected_run_day": "2026-09-02", "expected_source": "backfill", "export_day": "2026-09-01"},
    {"run_id": 4, "expected_run_day": "2026-09-08", "expected_source": "backfill", "export_day": "2026-09-07"}]'::jsonb),
  2, 'both lagged backfill runs match: 2 updated');
select is(pg_temp.cov(), '2=- 3=2026-09-01 4=2026-09-07 10=-', 'covered_through is set on runs 3 and 4 and on no other run (run 2 and the runner run untouched)');
select is(public._import_run_window_key(3), '2026-09-01'::date, 'the window of run 3 now ends on its export day');
select is(public._import_run_window_key(4), '2026-09-07'::date, 'the window of run 4 now ends on its export day');

select pg_temp.seed();
select is(public._backfill_import_export_days('[
    {"run_id": 10, "expected_run_day": "2026-11-05", "expected_source": "runner", "export_day": "2026-11-05"},
    {"run_id": 4, "expected_run_day": "2026-09-08", "expected_source": "backfill", "export_day": "2026-09-07"}]'::jsonb),
  2, 'a runner row matches too, whatever the order of the list');
select is(pg_temp.cov(), '2=- 3=- 4=2026-09-07 10=2026-11-05', 'only the two listed runs changed');

select pg_temp.seed();
select is(public._backfill_import_export_days('[
    {"run_id": 3, "expected_run_day": "2026-09-02", "expected_source": "backfill", "export_day": "2026-09-02"}]'::jsonb),
  1, 'an export day equal to the run day is allowed (sheet exported the same day)');

select pg_temp.seed();
select is(public._backfill_import_export_days('[
    {"run_id": 4, "expected_run_day": "2026-09-08", "expected_source": "backfill", "export_day": "2026-09-07"},
    {"run_id": 3, "expected_run_day": "2026-09-02", "expected_source": "backfill", "export_day": "2026-09-01"}]'::jsonb),
  2, 'the list order does not matter: runs are applied in run_id order');

-- ============================================================================================================
-- 3. refusals (each leaves everything unchanged)
-- ============================================================================================================
select pg_temp.seed();
select throws_like($$ select public._backfill_import_export_days('[
    {"run_id": 3, "expected_run_day": "2026-09-02", "expected_source": "backfill", "export_day": "2026-09-01"},
    {"run_id": 99, "expected_run_day": "2026-09-08", "expected_source": "backfill", "export_day": "2026-09-07"}]'::jsonb) $$,
  '%only 1 of 2 run ids exist%', 'a partial match raises');
select is(pg_temp.cov(), '2=- 3=- 4=- 10=-', 'and the run that did match was not written');

select throws_like($$ select public._backfill_import_export_days('[
    {"run_id": 3, "expected_run_day": "2026-09-02", "expected_source": "runner", "export_day": "2026-09-01"}]'::jsonb) $$,
  '%run 3 has source backfill, expected runner%', 'a source mismatch raises');
select throws_like($$ select public._backfill_import_export_days('[
    {"run_id": 3, "expected_run_day": "2026-09-03", "expected_source": "backfill", "export_day": "2026-09-01"}]'::jsonb) $$,
  '%run 3 has run_day 2026-09-02, expected 2026-09-03%', 'a run day mismatch raises');
select throws_like($$ select public._backfill_import_export_days('[
    {"run_id": 3, "expected_run_day": "2026-09-02", "expected_source": "backfill", "export_day": "2026-09-01"},
    {"run_id": 4, "expected_run_day": "2026-09-08", "expected_source": "runner", "export_day": "2026-09-07"}]'::jsonb) $$,
  '%run 4 has source backfill%', 'a mismatch on the second tuple raises as well');
select is(pg_temp.cov(), '2=- 3=- 4=- 10=-', 'and the first tuple, which was fine, was not written (all or nothing)');

update public.roster_import_runs set ok = false where run_id = 3;
select throws_like($$ select public._backfill_import_export_days('[
    {"run_id": 3, "expected_run_day": "2026-09-02", "expected_source": "backfill", "export_day": "2026-09-01"}]'::jsonb) $$,
  '%run 3 is not a finished-ok run%', 'a failed run raises');
update public.roster_import_runs set ok = true, finished_at = null where run_id = 3;
select throws_like($$ select public._backfill_import_export_days('[
    {"run_id": 3, "expected_run_day": "2026-09-02", "expected_source": "backfill", "export_day": "2026-09-01"}]'::jsonb) $$,
  '%run 3 is not a finished-ok run%', 'an unfinished run raises');

select pg_temp.seed();
update public.roster_import_runs set covered_through = '2026-09-01' where run_id = 3;
select throws_like($$ select public._backfill_import_export_days('[
    {"run_id": 3, "expected_run_day": "2026-09-02", "expected_source": "backfill", "export_day": "2026-09-01"}]'::jsonb) $$,
  '%run 3 already has covered_through 2026-09-01%', 'a covered_through that is already set raises (nothing is overwritten, even with the same value)');

select pg_temp.seed();
select throws_like($$ select public._backfill_import_export_days('[
    {"run_id": 3, "expected_run_day": "2026-09-02", "expected_source": "backfill", "export_day": "2026-09-03"}]'::jsonb) $$,
  '%export day 2026-09-03 is after the run day 2026-09-02%', 'an export day after the run day raises');
select throws_like($$ select public._backfill_import_export_days('[
    {"run_id": 3, "expected_run_day": "2026-09-02", "expected_source": "backfill", "export_day": "2026-08-25"}]'::jsonb) $$,
  '%not after the previous run''s end 2026-08-25%', 'an export day equal to the previous run''s end raises');
select throws_like($$ select public._backfill_import_export_days('[
    {"run_id": 3, "expected_run_day": "2026-09-02", "expected_source": "backfill", "export_day": "2026-08-20"}]'::jsonb) $$,
  '%not after the previous run''s end 2026-08-25%', 'an export day before the previous run''s end raises');
-- the previous run's end is ITS covered_through when it has one, including one set earlier in the same call
select throws_like($$ select public._backfill_import_export_days('[
    {"run_id": 3, "expected_run_day": "2026-09-02", "expected_source": "backfill", "export_day": "2026-09-01"},
    {"run_id": 4, "expected_run_day": "2026-09-08", "expected_source": "backfill", "export_day": "2026-09-01"}]'::jsonb) $$,
  '%export day 2026-09-01 of run 4 is not after the previous run''s end 2026-09-01%', 'the run set earlier in the same call counts as the previous run');
update public.roster_import_runs set covered_through = '2026-09-02' where run_id = 3;
select throws_like($$ select public._backfill_import_export_days('[
    {"run_id": 4, "expected_run_day": "2026-09-08", "expected_source": "backfill", "export_day": "2026-09-02"}]'::jsonb) $$,
  '%not after the previous run''s end 2026-09-02%', 'a previous run''s own covered_through is its end');

select pg_temp.seed();
select throws_ok($$ select public._backfill_import_export_days('[]'::jsonb) $$, '22023', null, 'an empty list raises');
select throws_ok($$ select public._backfill_import_export_days(null) $$, '22023', null, 'NULL raises');
select throws_ok($$ select public._backfill_import_export_days('{"run_id": 3}'::jsonb) $$, '22023', null, 'a non-array raises');
select throws_ok($$ select public._backfill_import_export_days('[{"run_id": 3, "expected_run_day": "2026-09-02", "expected_source": "backfill"}]'::jsonb) $$,
  '22023', null, 'a tuple without an export day raises');
select throws_ok($$ select public._backfill_import_export_days('[
    {"run_id": 3, "expected_run_day": "2026-09-02", "expected_source": "backfill", "export_day": "2026-09-01"},
    {"run_id": 3, "expected_run_day": "2026-09-02", "expected_source": "backfill", "export_day": "2026-09-01"}]'::jsonb) $$,
  '22023', null, 'a duplicated run id raises');
select is(pg_temp.cov(), '2=- 3=- 4=- 10=-', 'no refusal left a trace');

-- ============================================================================================================
-- 4. none of the run ids exist: the off-prod replay
-- ============================================================================================================
select pg_temp.seed();
select is(public._backfill_import_export_days('[
    {"run_id": 98, "expected_run_day": "2026-09-02", "expected_source": "backfill", "export_day": "2026-09-01"},
    {"run_id": 99, "expected_run_day": "2026-09-08", "expected_source": "backfill", "export_day": "2026-09-07"}]'::jsonb),
  0, 'no run id exists: returns 0 (with a NOTICE), no exception');
select is(pg_temp.cov(), '2=- 3=- 4=- 10=-', 'and nothing changed');
delete from public.roster_import_runs;
select is(public._backfill_import_export_days('[
    {"run_id": 3, "expected_run_day": "2026-09-02", "expected_source": "backfill", "export_day": "2026-09-01"},
    {"run_id": 4, "expected_run_day": "2026-09-08", "expected_source": "backfill", "export_day": "2026-09-07"}]'::jsonb),
  0, 'an empty roster_import_runs (a replay from zero) returns 0');

select * from finish();
rollback;
