-- Proof for the weekly-import spread schema (supabase/migrations/20261103140000_deployment_stats_import_spread.sql,
-- docs/brainstorms/2026-10-30-stats-import-days-design.md D3, D5, D6, F2, F7, F8). Run by `supabase test db`.
--   Part 1 (this block): deployment_stat_daily.estimated, roster_import_runs + begin/finish RPCs, roster_import_movements
--   + the insert trigger + backfill, deployment_stat_import_state, and the grants of all of them.
--   Part 2 (appended by T1b below the marker at the bottom): the events view, helper and compute_deployment_stats spread.
-- Keep `plan(n)` in step: add the new assertions to n when you append below the marker.
-- Synthetic fixtures only (.invalid addresses, deterministic uuids); everything rolls back. Timelines use explicit
-- created_at / started_at literals (UTC; Manila = UTC+8) so the linking tests never depend on the wall clock.
begin;
create extension if not exists pgtap with schema extensions;
select plan(233);

-- ---- fixtures: users (admin tier, department manager without the literal admin, plain guard), a guard + detachment to file movements for
insert into auth.users (id, email, aud, role) values
  ('a7a7a7a7-0000-4000-8000-0000000000a1', 'pgtap-ris-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000e1', 'pgtap-ris-dm@pgtap.invalid',    'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000d1', 'pgtap-ris-guard@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active' where id = 'a7a7a7a7-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['guard'], status = 'active' where id = 'a7a7a7a7-0000-4000-8000-0000000000d1';
-- Same trick as rls_client_groups.test.sql: drop the elevated-implies-admin constraint for this transaction so the department
-- manager really lacks the literal 'admin' (admin tier, but not the legacy literal).
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['department_manager'], status = 'active' where id = 'a7a7a7a7-0000-4000-8000-0000000000e1';

insert into public.clients (id, name) values ('a7a7a7a7-0000-4000-8000-0000000000c1', 'pgtap-ris client');
insert into public.detachments (id, name, area, city, client_id, start_date, status, reliever_ratio) values
  ('a7a7a7a7-0000-4000-8000-0000000000b1', 'pgtap-ris detachment', 'NCR', 'Pgtap City', 'a7a7a7a7-0000-4000-8000-0000000000c1', '2025-01-01', 'operational', '4:1');
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name) values
  ('a7a7a7a7-0000-4000-8000-0000000000f1', 'guard', 'on_duty', 'a7a7a7a7-0000-4000-8000-0000000000b1', 'pgtap', 'ris');

-- scratch ids/snapshots (superuser-only; role-switched sections below never read it)
create temp table t_ris(k text primary key, v text) on commit drop;

-- ============================================================================================================
-- 1. deployment_stat_daily.estimated  (D5 / F8)
-- ============================================================================================================
select has_column('public', 'deployment_stat_daily', 'estimated', 'deployment_stat_daily has an estimated column');
insert into public.deployment_stat_daily (day, metric_key, dim, value, source) values ('2000-01-01', 'pgtap_ris_default', '', 3, 'manual');
select is((select estimated from public.deployment_stat_daily where metric_key = 'pgtap_ris_default'), 0::numeric, 'estimated defaults to 0');
select throws_ok($$ insert into public.deployment_stat_daily (day, metric_key, dim, value, estimated, source) values ('2000-01-01', 'pgtap_ris_over', '', 2, 2.5, 'manual') $$,
  '23514', null, 'estimated above value is refused');
select throws_ok($$ insert into public.deployment_stat_daily (day, metric_key, dim, value, estimated, source) values ('2000-01-01', 'pgtap_ris_neg', '', 2, -0.5, 'manual') $$,
  '23514', null, 'a negative estimated is refused');
select lives_ok($$ insert into public.deployment_stat_daily (day, metric_key, dim, value, estimated, source) values ('2000-01-01', 'pgtap_ris_all', '', 2.5, 2.5, 'manual') $$,
  'estimated equal to value (a fully spread day) is allowed');
select lives_ok($$ insert into public.deployment_stat_daily (day, metric_key, dim, value, estimated, source) values ('2000-01-01', 'pgtap_ris_negval', '', -3, 0, 'manual') $$,
  'estimated 0 on a negative value (a sheet/manual correction) is allowed');
select throws_ok($$ insert into public.deployment_stat_daily (day, metric_key, dim, value, estimated, source) values ('2000-01-01', 'pgtap_ris_negest', '', -3, 1, 'manual') $$,
  '23514', null, 'a positive estimated on a negative value is refused');

-- ============================================================================================================
-- 2. structure, constraints, tripwire
-- ============================================================================================================
select is((select count(*)::int from pg_class where oid in ('public.roster_import_runs'::regclass, 'public.roster_import_movements'::regclass,
                                                            'public.deployment_stat_import_state'::regclass) and relrowsecurity), 3,
  'RLS is enabled on the runs, movements and import-state tables');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename in ('roster_import_runs', 'roster_import_movements')), 0,
  'the runs and movements tables carry no policy (service role only)');
select has_column('public', 'roster_import_runs', 'ok', 'roster_import_runs records the outcome of a run (R1-B1)');
select has_column('public', 'roster_import_movements', 'import_effective_date', 'roster_import_movements keeps the date the import wrote (R1-B3)');
select throws_ok($$ insert into public.roster_import_runs (run_day, started_at, source) values ('2026-03-01', '2026-03-01 00:00+00', 'cron') $$,
  '23514', null, 'roster_import_runs.source accepts only runner or backfill');
select throws_ok($$ insert into public.roster_import_runs (run_day, started_at, finished_at) values ('2026-03-01', '2026-03-01 02:00+00', '2026-03-01 01:00+00') $$,
  '23514', null, 'a run cannot finish before it started');
with ins as (insert into public.roster_import_runs (run_day, started_at) values ('2026-03-01', '2026-03-01 00:00+00') returning source)
select is((select source from ins), 'runner', 'a run defaults to source runner');
select is((select pg_get_triggerdef(t.oid) like '%AFTER INSERT ON public.guard_movement_reports%'
                                     and pg_get_triggerdef(t.oid) like '%WHEN%0005a5%'
             from pg_trigger t where t.tgrelid = 'public.guard_movement_reports'::regclass and t.tgname = 'trg_roster_import_movement_record'), true,
  'the recorder is an AFTER INSERT trigger on guard_movement_reports with a WHEN clause on the system actor');
select is((select p.prosecdef and exists (select 1 from unnest(p.proconfig) c where c like 'search_path=%')
             from pg_proc p where p.oid = 'public.roster_import_movement_record()'::regprocedure), true,
  'the trigger function is SECURITY DEFINER with a pinned search_path');
-- F2 tripwire: the import's filing text and actor must stay in the live reseed function, or the recorder silently stops matching.
select ok((select p.prosrc like '%Auto-filed by roster reseed%' from pg_proc p where p.proname = '_reseed_employees_run' and p.pronamespace = 'public'::regnamespace
             order by p.oid desc limit 1),
  '_reseed_employees_run still files movements with the "Auto-filed by roster reseed" text');
select ok((select p.prosrc like '%00000000-0000-0000-0000-0000000005a5%' from pg_proc p where p.proname = '_reseed_employees_run' and p.pronamespace = 'public'::regnamespace
             order by p.oid desc limit 1),
  '_reseed_employees_run still files movements as the system actor ...0005a5');
select ok((select p.prosrc like '%v_flip_at := clock_timestamp()%' from pg_proc p where p.proname = '_reseed_employees_run' and p.pronamespace = 'public'::regnamespace),
  '_reseed_employees_run stamps its flips and filings after the row locks (20261108120100): the statistics order them by these stamps');

-- ============================================================================================================
-- 3. the insert trigger
-- ============================================================================================================
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, prior_status, notes) values
  -- M1: the import (actor + prefix), M2: prefix by another user, M3: the actor without the prefix, M4: the actor with no notes
  ('a7a7a7a7-0000-4000-8000-000000000101', 'a7a7a7a7-0000-4000-8000-0000000000f1', 'a7a7a7a7-0000-4000-8000-0000000000b1', 'suspended', '2026-03-01', 'acknowledged',
   '00000000-0000-0000-0000-0000000005a5', 'on_duty', 'Auto-filed by roster reseed — sheet moved status on_duty → suspended; sheet carries no dates'),
  ('a7a7a7a7-0000-4000-8000-000000000102', 'a7a7a7a7-0000-4000-8000-0000000000f1', 'a7a7a7a7-0000-4000-8000-0000000000b1', 'suspended', '2026-03-01', 'acknowledged',
   'a7a7a7a7-0000-4000-8000-0000000000a1', 'on_duty', 'Auto-filed by roster reseed — typed by a person'),
  ('a7a7a7a7-0000-4000-8000-000000000103', 'a7a7a7a7-0000-4000-8000-0000000000f1', 'a7a7a7a7-0000-4000-8000-0000000000b1', 'suspended', '2026-03-01', 'acknowledged',
   '00000000-0000-0000-0000-0000000005a5', 'on_duty', 'AWOL auto-flip by the cron'),
  ('a7a7a7a7-0000-4000-8000-000000000104', 'a7a7a7a7-0000-4000-8000-0000000000f1', 'a7a7a7a7-0000-4000-8000-0000000000b1', 'suspended', '2026-03-01', 'acknowledged',
   '00000000-0000-0000-0000-0000000005a5', 'on_duty', null);

select is((select count(*)::int from public.roster_import_movements where movement_id = 'a7a7a7a7-0000-4000-8000-000000000101'), 1,
  'a movement by the system actor with the import text is recorded');
select is((select count(*)::int from public.roster_import_movements where movement_id = 'a7a7a7a7-0000-4000-8000-000000000102'), 0,
  'the import text typed by another user is not recorded');
select is((select count(*)::int from public.roster_import_movements where movement_id = 'a7a7a7a7-0000-4000-8000-000000000103'), 0,
  'a movement by the system actor without the import text is not recorded');
select is((select count(*)::int from public.roster_import_movements where movement_id = 'a7a7a7a7-0000-4000-8000-000000000104'), 0,
  'a movement by the system actor with NULL notes is not recorded');
-- no run covers now() yet: the fallback day is the Manila date of created_at, copied with created_at (never effective_date, F7)
select is((select (m.run_id is null and m.run_day = (g.created_at at time zone 'Asia/Manila')::date and m.created_at = g.created_at and m.run_day <> g.effective_date)
             from public.roster_import_movements m join public.guard_movement_reports g on g.id = m.movement_id
            where m.movement_id = 'a7a7a7a7-0000-4000-8000-000000000101'), true,
  'with no covering run the row has run_id NULL, run_day = Manila date of created_at (not effective_date) and a copy of created_at');

insert into t_ris select 'm1_before', m::text from public.roster_import_movements m where movement_id = 'a7a7a7a7-0000-4000-8000-000000000101';
update public.guard_movement_reports set notes = 'edited by a human', effective_date = '2026-03-09' where id = 'a7a7a7a7-0000-4000-8000-000000000101';
select is((select m::text from public.roster_import_movements m where movement_id = 'a7a7a7a7-0000-4000-8000-000000000101'), (select v from t_ris where k = 'm1_before'),
  'editing the movement''s notes and effective_date leaves its provenance row unchanged');
select is((select import_effective_date from public.roster_import_movements where movement_id = 'a7a7a7a7-0000-4000-8000-000000000101'), '2026-03-01'::date,
  'the date the import wrote is kept after the movement was re-dated (R1-B3)');
update public.guard_movement_reports set notes = 'Auto-filed by roster reseed — added later' where id = 'a7a7a7a7-0000-4000-8000-000000000103';
select is((select count(*)::int from public.roster_import_movements where movement_id = 'a7a7a7a7-0000-4000-8000-000000000103'), 0,
  'adding the import text to a movement after the insert records nothing (insert-time snapshot)');
delete from public.guard_movement_reports where id = 'a7a7a7a7-0000-4000-8000-000000000101';
select is((select count(*)::int from public.roster_import_movements where movement_id = 'a7a7a7a7-0000-4000-8000-000000000101'), 0,
  'deleting the movement deletes its provenance row');

-- ============================================================================================================
-- 4. linking to runs  (F2, F7). Timeline in UTC; Manila = UTC+8.
--   run A  opens 2026-03-10 15:50 UTC = 23:50 Manila on the 10th
--   a1 16:10 UTC (00:10 Manila on the 11th)   in A         -> A, run_day = 10th (the run's day, not the movement's)
--   a2 21:49 UTC (A + 5 h 59 min)             in A, open   -> A (an open run counts for 6 hours)
--   a3 21:51 UTC (A + 6 h 01 min)             after that   -> no run
--   A is finished and its end pinned to 16:50 UTC
--   a4 16:20 UTC in the closed window -> A;  a5 17:20 UTC after it -> no run
--   run B  16:40 - 19:00 UTC overlaps A;  b1 16:45 UTC is in both -> B (the later start wins)
-- ============================================================================================================
insert into public.roster_import_runs (run_id, run_day, started_at) overriding system value values (910001, '2026-03-10', '2026-03-10 15:50:00+00');
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, prior_status, notes, created_at)
select ('a7a7a7a7-0000-4000-8000-00000000020' || v.n)::uuid, 'a7a7a7a7-0000-4000-8000-0000000000f1', 'a7a7a7a7-0000-4000-8000-0000000000b1', 'suspended',
       '2026-03-10', 'acknowledged', '00000000-0000-0000-0000-0000000005a5', 'on_duty', 'Auto-filed by roster reseed — fixture ' || v.n, v.ts::timestamptz
  from (values (1, '2026-03-10 16:10:00+00'), (2, '2026-03-10 21:49:00+00'), (3, '2026-03-10 21:51:00+00')) as v(n, ts);

select is((select m.run_id from public.roster_import_movements m where m.movement_id = 'a7a7a7a7-0000-4000-8000-000000000201'), 910001::bigint,
  'a movement created inside an open run links to that run');
select is((select m.run_day from public.roster_import_movements m where m.movement_id = 'a7a7a7a7-0000-4000-8000-000000000201'), '2026-03-10'::date,
  'across Manila midnight the movement takes the run''s day (the 10th), not its own created date (the 11th)');
select is((select m.run_id from public.roster_import_movements m where m.movement_id = 'a7a7a7a7-0000-4000-8000-000000000202'), 910001::bigint,
  'an open run still covers a movement 5 h 59 min after it started');
select is((select (m.run_id is null and m.run_day = '2026-03-11'::date) from public.roster_import_movements m where m.movement_id = 'a7a7a7a7-0000-4000-8000-000000000203'), true,
  'an open run stops covering at 6 hours: the next movement has no run and falls back to its Manila created date');

select lives_ok($$ select public.finish_roster_import_run(910001) $$, 'finish_roster_import_run closes an open run');
select ok((select finished_at is not null and finished_at >= started_at from public.roster_import_runs where run_id = 910001), 'the finished run has finished_at set');
update public.roster_import_runs set finished_at = '2026-03-10 16:50:00+00' where run_id = 910001;   -- pin the end for the timeline
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, prior_status, notes, created_at)
select ('a7a7a7a7-0000-4000-8000-00000000020' || v.n)::uuid, 'a7a7a7a7-0000-4000-8000-0000000000f1', 'a7a7a7a7-0000-4000-8000-0000000000b1', 'suspended',
       '2026-03-10', 'acknowledged', '00000000-0000-0000-0000-0000000005a5', 'on_duty', 'Auto-filed by roster reseed — fixture ' || v.n, v.ts::timestamptz
  from (values (4, '2026-03-10 16:20:00+00'), (5, '2026-03-10 17:20:00+00')) as v(n, ts);
select is((select m.run_id from public.roster_import_movements m where m.movement_id = 'a7a7a7a7-0000-4000-8000-000000000204'), 910001::bigint,
  'a movement created inside a finished run''s window still links to it');
select is((select (m.run_id is null and m.run_day = '2026-03-11'::date) from public.roster_import_movements m where m.movement_id = 'a7a7a7a7-0000-4000-8000-000000000205'), true,
  'after the run finished, a later movement does not link: run_id NULL, run_day = Manila date of created_at');

insert into public.roster_import_runs (run_id, run_day, started_at, finished_at) overriding system value values (910002, '2026-03-10', '2026-03-10 16:40:00+00', '2026-03-10 19:00:00+00');
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, prior_status, notes, created_at) values
  ('a7a7a7a7-0000-4000-8000-000000000301', 'a7a7a7a7-0000-4000-8000-0000000000f1', 'a7a7a7a7-0000-4000-8000-0000000000b1', 'suspended', '2026-03-10', 'acknowledged',
   '00000000-0000-0000-0000-0000000005a5', 'on_duty', 'Auto-filed by roster reseed — overlap', '2026-03-10 16:45:00+00');
select is((select m.run_id from public.roster_import_movements m where m.movement_id = 'a7a7a7a7-0000-4000-8000-000000000301'), 910002::bigint,
  'when two runs'' windows contain the movement, the run that started later wins');

-- deleting a run keeps its movements (run_id goes NULL, the day is kept)
delete from public.roster_import_runs where run_id = 910002;
select is((select (m.run_id is null and m.run_day = '2026-03-10'::date) from public.roster_import_movements m where m.movement_id = 'a7a7a7a7-0000-4000-8000-000000000301'), true,
  'deleting a run keeps its movements, with run_id NULL and the run_day unchanged');

-- ============================================================================================================
-- 5. begin / finish
-- ============================================================================================================
-- Fixtures relative to the transaction start: S1 open 8 h with one linked movement an hour in, S2 open 9 h with none, S3 open 5 h (not stale).
insert into public.roster_import_runs (run_id, run_day, started_at, source) overriding system value
select v.id, (v.st at time zone 'Asia/Manila')::date, v.st, 'runner'
  from (values (910011, now() - interval '8 hours'), (910012, now() - interval '9 hours'), (910013, now() - interval '5 hours')) as v(id, st);
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, prior_status, notes, created_at) values
  ('a7a7a7a7-0000-4000-8000-000000000401', 'a7a7a7a7-0000-4000-8000-0000000000f1', 'a7a7a7a7-0000-4000-8000-0000000000b1', 'suspended', '2026-03-10', 'acknowledged',
   '00000000-0000-0000-0000-0000000005a5', 'on_duty', 'Auto-filed by roster reseed — stale run', now() - interval '7 hours');
select is((select run_id from public.roster_import_movements where movement_id = 'a7a7a7a7-0000-4000-8000-000000000401'), 910011::bigint,
  'fixture check: the stale-run movement is linked to S1 (the later start of the two open runs covering it)');

-- 910013 (the highest id) is an open run the start check would refuse to open on; both begins accept it by id, as this section is about the idle close and run ids, not that check
insert into t_ris select 'begin1', public.begin_roster_import_run(910013)::text;
insert into t_ris select 'begin2', public.begin_roster_import_run(910013)::text;
select ok((select v::bigint from t_ris where k = 'begin2') > (select v::bigint from t_ris where k = 'begin1'), 'begin_roster_import_run returns increasing run ids');
select is((select r.source || '/' || coalesce(r.finished_at::text, 'open') || '/' || (r.run_day = (r.started_at at time zone 'Asia/Manila')::date)::text
             from public.roster_import_runs r where r.run_id = (select v::bigint from t_ris where k = 'begin1')), 'runner/open/true',
  'a begun run is source runner, open, with run_day = the Manila date of started_at');
select ok((select r.started_at >= now() from public.roster_import_runs r where r.run_id = (select v::bigint from t_ris where k = 'begin1')),
  'a begun run starts at the real clock (clock_timestamp), not before the transaction');
select is((select finished_at from public.roster_import_runs where run_id = 910011), now() - interval '7 hours',
  'begin closes a stale open run at the time of its last linked movement');
select is((select finished_at from public.roster_import_runs where run_id = 910012), (select started_at from public.roster_import_runs where run_id = 910012),
  'begin closes a stale open run with no movements at its own start');
select is((select finished_at from public.roster_import_runs where run_id = 910013), null,
  'begin leaves an open run younger than 6 hours alone');

insert into t_ris select 'fin_before', finished_at::text from public.roster_import_runs where run_id = 910011;
select lives_ok($$ select public.finish_roster_import_run(910011) $$, 'finishing an already finished run does not raise');
select is((select finished_at::text from public.roster_import_runs where run_id = 910011), (select v from t_ris where k = 'fin_before'),
  'finish is idempotent: an already finished run keeps its finished_at');
select throws_ok($$ select public.finish_roster_import_run(987654321) $$, 'P0002', null, 'finish on a run that does not exist raises');
-- R1-B1: the outcome of a run
select is((select count(*)::int from pg_proc where proname = 'finish_roster_import_run' and pronamespace = 'public'::regnamespace), 1,
  'exactly one finish_roster_import_run exists (no stale one-argument overload next to the new signature)');
-- 910011 was closed as stale by the begin above, which marks it FAILED as a GUESS (R2-F3; closed_stale since 20261105120000). The finish(910011) call above
-- is the tooling's explicit outcome and REPLACES that guess: it reinstates the run (ok again, finished_at kept; asserted in
-- deployment_stats_import_returns.test.sql). The default outcome is therefore shown on the runs the tooling begins itself: begin2 is still open, begin1 is finished here.
select lives_ok($$ select public.finish_roster_import_run((select v::bigint from t_ris where k = 'begin1')) $$, 'finish_roster_import_run(run_id) closes a begun run');
select is((select ok and finished_at is not null from public.roster_import_runs where run_id = (select v::bigint from t_ris where k = 'begin1'))
          and (select ok and finished_at is null from public.roster_import_runs where run_id = (select v::bigint from t_ris where k = 'begin2')), true,
  'a run is ok by default, and finish_roster_import_run(run_id) leaves it ok');
select lives_ok($$ select public.finish_roster_import_run(910013, false) $$, 'finish_roster_import_run(run_id, false) records a failed run');
select is((select (not ok)::text || ' ' || (finished_at is not null)::text from public.roster_import_runs where run_id = 910013), 'true true',
  'the failed run is kept for audit, marked not ok, and closed');
select lives_ok($$ select public.finish_roster_import_run(910013) $$, 'a later plain finish does not raise');
select is((select ok from public.roster_import_runs where run_id = 910013), false, 'a failure is sticky: a later plain finish does not turn the failed run back into a success');
select lives_ok($$ select public.finish_roster_import_run((select v::bigint from t_ris where k = 'begin2'), null) $$, 'a NULL outcome is the default (ok)');
select is((select ok and finished_at is not null from public.roster_import_runs where run_id = (select v::bigint from t_ris where k = 'begin2')), true, 'and leaves the run ok');

-- ============================================================================================================
-- 6. backfill (verbatim copy of section 3c of the migration; scripts/__tests__/roster-import-backfill-copy.test.ts fails if the two drift)
-- ============================================================================================================
-- Movements the old import filed before the recorder existed: trigger off while inserting, then the backfill statements.
-- day 1 (Manila 2026-02-03): two import movements; day 2 (Manila 2026-02-11, created 2026-02-10 23:30 UTC): one; plus two that must be ignored.
delete from public.roster_import_movements;
delete from public.roster_import_runs;
delete from public.guard_movement_reports where submitted_by = '00000000-0000-0000-0000-0000000005a5';   -- the earlier sections' fixtures
alter table public.guard_movement_reports disable trigger trg_roster_import_movement_record;
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, prior_status, notes, created_at) values
  ('a7a7a7a7-0000-4000-8000-000000000501', 'a7a7a7a7-0000-4000-8000-0000000000f1', 'a7a7a7a7-0000-4000-8000-0000000000b1', 'suspended', '2026-02-03', 'acknowledged',
   '00000000-0000-0000-0000-0000000005a5', 'on_duty', 'Auto-filed by roster reseed — old 1', '2026-02-03 02:00:00+00'),
  ('a7a7a7a7-0000-4000-8000-000000000502', 'a7a7a7a7-0000-4000-8000-0000000000f1', 'a7a7a7a7-0000-4000-8000-0000000000b1', 'suspended', '2026-02-05', 'acknowledged',
   '00000000-0000-0000-0000-0000000005a5', 'on_duty', 'Auto-filed by roster reseed — old 2 (a person re-dated it to the 5th)', '2026-02-03 05:00:00+00'),
  ('a7a7a7a7-0000-4000-8000-000000000503', 'a7a7a7a7-0000-4000-8000-0000000000f1', 'a7a7a7a7-0000-4000-8000-0000000000b1', 'suspended', '2026-02-11', 'acknowledged',
   '00000000-0000-0000-0000-0000000005a5', 'on_duty', 'Auto-filed by roster reseed — old 3', '2026-02-10 23:30:00+00'),
  ('a7a7a7a7-0000-4000-8000-000000000504', 'a7a7a7a7-0000-4000-8000-0000000000f1', 'a7a7a7a7-0000-4000-8000-0000000000b1', 'suspended', '2026-02-03', 'acknowledged',
   '00000000-0000-0000-0000-0000000005a5', 'on_duty', 'filed by hand', '2026-02-03 03:00:00+00'),
  ('a7a7a7a7-0000-4000-8000-000000000505', 'a7a7a7a7-0000-4000-8000-0000000000f1', 'a7a7a7a7-0000-4000-8000-0000000000b1', 'suspended', '2026-02-03', 'acknowledged',
   'a7a7a7a7-0000-4000-8000-0000000000a1', 'on_duty', 'Auto-filed by roster reseed — typed by a person', '2026-02-03 03:30:00+00');
alter table public.guard_movement_reports enable trigger trg_roster_import_movement_record;

create function pg_temp.backfill() returns void language sql as $bf$
-- >>> backfill (copied verbatim into supabase/tests/deployment_stats_import_spread.test.sql; scripts/__tests__/roster-import-backfill-copy.test.ts keeps the two equal)
INSERT INTO public.roster_import_runs (run_day, started_at, finished_at, source)
SELECT g.d, g.first_at - interval '60 minutes', g.last_at + interval '60 minutes', 'backfill'
  FROM (
    SELECT (m.created_at AT TIME ZONE 'Asia/Manila')::date AS d,
           min(m.created_at) AS first_at,
           max(m.created_at) AS last_at
      FROM public.guard_movement_reports m
     WHERE m.submitted_by = '00000000-0000-0000-0000-0000000005a5'::uuid
       AND m.notes LIKE 'Auto-filed by roster reseed%'
     GROUP BY 1
  ) g
 WHERE NOT EXISTS (
         SELECT 1 FROM public.roster_import_runs r
          WHERE r.source = 'backfill' AND r.run_day = g.d)
 ORDER BY g.d;

INSERT INTO public.roster_import_movements (movement_id, run_id, run_day, created_at, import_effective_date)
SELECT m.id,
       (SELECT r.run_id FROM public.roster_import_runs r
         WHERE r.source = 'backfill' AND r.run_day = (m.created_at AT TIME ZONE 'Asia/Manila')::date
         ORDER BY r.run_id DESC LIMIT 1),
       (m.created_at AT TIME ZONE 'Asia/Manila')::date,
       m.created_at,
       (m.created_at AT TIME ZONE 'Asia/Manila')::date
  FROM public.guard_movement_reports m
 WHERE m.submitted_by = '00000000-0000-0000-0000-0000000005a5'::uuid
   AND m.notes LIKE 'Auto-filed by roster reseed%'
ON CONFLICT (movement_id) DO NOTHING;
-- <<< backfill
$bf$;

select lives_ok($$ select pg_temp.backfill() $$, 'the backfill runs');
select is((select string_agg(run_day::text || ' ' || source || ' ' || to_char(started_at at time zone 'UTC', 'DD HH24:MI') || '-' || to_char(finished_at at time zone 'UTC', 'DD HH24:MI'), ' | ' order by run_day)
             from public.roster_import_runs),
  '2026-02-03 backfill 03 01:00-03 06:00 | 2026-02-11 backfill 10 22:30-11 00:30',
  'one backfill run per Manila day, from first created_at - 60 min to last created_at + 60 min');
select is((select string_agg(m.movement_id::text || ' ' || m.run_day::text || ' ' || (r.run_day = m.run_day and r.source = 'backfill')::text, ' | ' order by m.movement_id)
             from public.roster_import_movements m join public.roster_import_runs r on r.run_id = m.run_id),
  'a7a7a7a7-0000-4000-8000-000000000501 2026-02-03 true | a7a7a7a7-0000-4000-8000-000000000502 2026-02-03 true | a7a7a7a7-0000-4000-8000-000000000503 2026-02-11 true',
  'only the actor + prefix movements are recorded, each linked to its day''s backfill run (a hand-typed or other-user row is not)');
select is((select string_agg(m.movement_id::text || ' ' || m.import_effective_date::text, ' | ' order by m.movement_id) from public.roster_import_movements m),
  'a7a7a7a7-0000-4000-8000-000000000501 2026-02-03 | a7a7a7a7-0000-4000-8000-000000000502 2026-02-03 | a7a7a7a7-0000-4000-8000-000000000503 2026-02-11',
  'the backfill takes the date the import wrote from created_at (Manila), not from the movement''s current effective_date (a re-dated one stays exact)');
select is((select string_agg(distinct ok::text, ',') from public.roster_import_runs), 'true', 'backfilled runs count as successful');
select lives_ok($$ select pg_temp.backfill() $$, 'the backfill runs a second time');
select is((select count(*)::int from public.roster_import_runs) || '/' || (select count(*)::int from public.roster_import_movements), '2/3',
  'the backfill is idempotent: a second run adds no run and no movement row');
delete from public.roster_import_movements;
delete from public.roster_import_runs;
delete from public.guard_movement_reports where submitted_by = '00000000-0000-0000-0000-0000000005a5';
select lives_ok($$ select pg_temp.backfill() $$, 'on a database with no import movements the backfill is a no-op and raises nothing');
select is((select count(*)::int from public.roster_import_runs) + (select count(*)::int from public.roster_import_movements), 0, 'and writes nothing');

-- ============================================================================================================
-- 7. grants: runs / movements / RPCs are service_role only
-- ============================================================================================================
select ok(not has_function_privilege('anon', 'public.begin_roster_import_run(bigint)', 'EXECUTE') and not has_function_privilege('authenticated', 'public.begin_roster_import_run(bigint)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.begin_roster_import_run(bigint)', 'EXECUTE'), 'begin_roster_import_run: EXECUTE for service_role only');
select ok(not has_function_privilege('anon', 'public.finish_roster_import_run(bigint,boolean)', 'EXECUTE') and not has_function_privilege('authenticated', 'public.finish_roster_import_run(bigint,boolean)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.finish_roster_import_run(bigint,boolean)', 'EXECUTE'), 'finish_roster_import_run: EXECUTE for service_role only');
select ok((select bool_and(p.prosecdef and exists (select 1 from unnest(p.proconfig) c where c like 'search_path=%'))
             from pg_proc p where p.oid in ('public.begin_roster_import_run(bigint)'::regprocedure, 'public.finish_roster_import_run(bigint,boolean)'::regprocedure)),
  'both RPCs are SECURITY DEFINER with a pinned search_path');
select ok(not has_table_privilege('anon', 'public.roster_import_runs', 'SELECT') and not has_table_privilege('authenticated', 'public.roster_import_runs', 'SELECT')
          and not has_table_privilege('authenticated', 'public.roster_import_runs', 'INSERT')
          and not has_table_privilege('anon', 'public.roster_import_movements', 'SELECT') and not has_table_privilege('authenticated', 'public.roster_import_movements', 'SELECT')
          and not has_table_privilege('authenticated', 'public.roster_import_movements', 'INSERT'),
  'anon and authenticated hold no privilege on the runs and movements tables');

set local role anon;
select throws_ok($$ select public.begin_roster_import_run() $$, '42501', null, 'anon cannot call begin_roster_import_run');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a7a7a7a7-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok($$ select public.begin_roster_import_run() $$, '42501', null, 'an admin session cannot call begin_roster_import_run');
select throws_ok($$ select public.finish_roster_import_run(910011) $$, '42501', null, 'an admin session cannot call finish_roster_import_run');
select throws_ok($$ select count(*) from public.roster_import_runs $$, '42501', null, 'an admin session cannot read roster_import_runs');
select throws_ok($$ insert into public.roster_import_runs (run_day, started_at) values ('2026-03-01', '2026-03-01 00:00+00') $$, '42501', null, 'an admin session cannot insert a run');
select throws_ok($$ select count(*) from public.roster_import_movements $$, '42501', null, 'an admin session cannot read roster_import_movements');
select throws_ok($$ insert into public.roster_import_movements (movement_id, run_day, created_at) values ('a7a7a7a7-0000-4000-8000-000000000102', '2026-03-01', now()) $$,
  '42501', null, 'an admin session cannot insert a provenance row');
reset role;
set local role service_role;
select lives_ok($$ select public.begin_roster_import_run() $$, 'service_role can call begin_roster_import_run');
select lives_ok($$ select count(*) from public.roster_import_runs $$, 'service_role can read roster_import_runs');
select lives_ok($$ select count(*) from public.roster_import_movements $$, 'service_role can read roster_import_movements');
reset role;

-- ============================================================================================================
-- 8. deployment_stat_import_state: RLS read for the active admin tier only (20261111100000), writes for service_role only
-- ============================================================================================================
-- the migration's own recompute (floor -> yesterday) already wrote a state row for every day, so start from an empty table
delete from public.deployment_stat_import_state;
insert into public.deployment_stat_import_state (day, awaiting, run_day, window_start, batch_events, batch_returns) values
  ('2026-10-20', false, '2026-10-28', '2026-10-15', 72, 44), ('2026-10-29', true, null, null, null, null);
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'deployment_stat_import_state'
             and cmd = 'SELECT' and roles = '{authenticated}' and qual like '%is_active_user%' and qual like '%is_admin_tier%'), 1,
  'deployment_stat_import_state has one SELECT policy for authenticated: the active admin tier (20261111100000), like deployment_stat_daily_read');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'deployment_stat_import_state'), 1,
  'and no other policy (no write policy)');
select ok(has_table_privilege('authenticated', 'public.deployment_stat_import_state', 'SELECT') and not has_table_privilege('authenticated', 'public.deployment_stat_import_state', 'INSERT')
          and not has_table_privilege('authenticated', 'public.deployment_stat_import_state', 'UPDATE') and not has_table_privilege('authenticated', 'public.deployment_stat_import_state', 'DELETE')
          and not has_table_privilege('anon', 'public.deployment_stat_import_state', 'SELECT')
          and has_table_privilege('service_role', 'public.deployment_stat_import_state', 'INSERT'),
  'grants: authenticated SELECT only, anon nothing, service_role writes');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a7a7a7a7-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is((select count(*)::int from public.deployment_stat_import_state), 2, 'an admin reads the import state');
select throws_ok($$ insert into public.deployment_stat_import_state (day, awaiting) values ('2026-10-30', true) $$, '42501', null, 'an admin session cannot write the import state');
select set_config('request.jwt.claims', '{"sub":"a7a7a7a7-0000-4000-8000-0000000000e1","role":"authenticated"}', true);
select is((select count(*)::int from public.deployment_stat_import_state), 2, 'a department manager reads the import state');
select set_config('request.jwt.claims', '{"sub":"a7a7a7a7-0000-4000-8000-0000000000d1","role":"authenticated"}', true);
select is((select count(*)::int from public.deployment_stat_import_state), 0, 'a plain guard account reads no import state: the statistics tables are admin-tier only since 20261111100000');
reset role;
set local role anon;
select throws_ok($$ select count(*) from public.deployment_stat_import_state $$, '42501', null, 'anon cannot read the import state');
reset role;
set local role service_role;
select lives_ok($$ update public.deployment_stat_import_state set awaiting = false where day = '2026-10-29' $$, 'service_role can write the import state');
reset role;

-- ===== Part 2 (T1b): the event expansion, view, day helper and compute_deployment_stats =====
-- ============================================================================================================
-- 9. Part 2: the event expansion, the view, the day helper, compute_deployment_stats  (synthetic fixtures)
-- ============================================================================================================
-- Timeline (stat days, Manila; timestamps UTC): recorded runs R1 2026-10-14, R2 2026-10-21 (7 days apart), R3 2026-11-03; a run day
-- 2026-10-28 with NO run record (its import movement is unlinked); the zero floor is 2026-08-13. Windows: R1 10-08..10-14 (first run:
-- run day - 6), R2 10-15..10-21, 10-28 -> 10-22..10-28, R3 10-29..11-03 (crosses the month boundary).
create function pg_temp.g(n int) returns uuid language sql as $f$ select ('a7a7a7a7-0000-4000-8000-0000000002' || lpad(n::text, 2, '0'))::uuid $f$;
create function pg_temp.m(n int) returns uuid language sql as $f$ select ('a7a7a7a7-0000-4000-8000-0000000003' || lpad(n::text, 2, '0'))::uuid $f$;

insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.g(n), 'guard', 'on_duty', 'a7a7a7a7-0000-4000-8000-0000000000b1', 'pgtap', 'ris' || n from generate_series(1, 59) n;
delete from public.employees_status_audit;
delete from public.roster_import_movements;
delete from public.roster_import_runs;
delete from public.guard_movement_reports where submitted_by in ('00000000-0000-0000-0000-0000000005a5', 'a7a7a7a7-0000-4000-8000-0000000000a1');
delete from public.guard_movement_audit;

-- ---- the evidence of a leave cycle (R4 recheck, Codex P2): guard_movement_audit, written by the DB trigger, one entry per change ----
-- The import return's cycle check dates an out-movement by the guard_movement_audit entry that APPLIED it: the LATEST entry (an INSERT, or an
-- UPDATE of review_status) that left the movement in an applied state (acknowledged / flagged / deployed / borrowed) from a state that is not
-- (or filed it applied in the first place). A re-flag (acknowledged <-> flagged) is applied -> applied and so not an application; an undo
-- (-> pending) followed by a new acknowledge is, and the new one is the moment. The entries belong to the movement (movement_id), never to the
-- guard, so two open movements of one guard cannot borrow each other's moment. TRIPWIRE: the REAL trigger, driven through the transitions the
-- app makes (file pending, acknowledge, flag, undo, acknowledge again), must write exactly the triples the rule reads.
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, prior_status, notes) values
  (pg_temp.m(99), pg_temp.g(1), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave', '2026-12-01', 'pending', 'a7a7a7a7-0000-4000-8000-0000000000a1', 'on_duty', 'trigger tripwire');
update public.guard_movement_reports set review_status = 'acknowledged' where id = pg_temp.m(99);
update public.guard_movement_reports set review_status = 'flagged'      where id = pg_temp.m(99);
update public.guard_movement_reports set review_status = 'pending'      where id = pg_temp.m(99);
update public.guard_movement_reports set review_status = 'acknowledged' where id = pg_temp.m(99);
select is((select string_agg(a.op || ':' || coalesce(a.old_row ->> 'review_status', '-') || '>' || (a.new_row ->> 'review_status'), ' ' order by a.op || ':' || coalesce(a.old_row ->> 'review_status', '-') || '>' || (a.new_row ->> 'review_status'))
             from public.guard_movement_audit a where a.movement_id = pg_temp.m(99)),
  'insert:->pending update:acknowledged>flagged update:flagged>pending update:pending>acknowledged update:pending>acknowledged',
  'tripwire: trg_guard_movement_audit writes an insert entry and one update entry per review_status change, each with the old and new review_status the cycle check reads');
select ok(has_table_privilege('service_role', 'public.guard_movement_audit', 'SELECT'), 'service_role (the expansion''s invoker) can read guard_movement_audit');
delete from public.guard_movement_audit where movement_id = pg_temp.m(99);
delete from public.guard_movement_reports where id = pg_temp.m(99);
-- From here on every fixture writes the entries itself, with explicit instants: the trigger would stamp each fixture movement with now().
alter table public.guard_movement_reports disable trigger trg_guard_movement_audit;
-- one guard_movement_audit entry as the trigger writes it (only the review_status keys of the two snapshots matter to the rule). It returns
-- no rows, so a call prints nothing between the TAP lines.
create function pg_temp.ga(p_movement uuid, p_op text, p_from text, p_to text, p_at timestamptz) returns setof int language sql as $f$
  insert into public.guard_movement_audit (movement_id, op, changed_by, changed_at, old_row, new_row)
  values (p_movement, p_op, 'a7a7a7a7-0000-4000-8000-0000000000a1', p_at,
          case when p_op = 'update' then jsonb_build_object('review_status', p_from) end,
          jsonb_build_object('review_status', p_to));
  select 1 where false
$f$;

-- 9a. a first run near the floor: its window starts AT the floor, never before (run day - 6 would be 2026-08-09)
insert into public.roster_import_runs (run_id, run_day, started_at, finished_at) overriding system value values (920001, '2026-08-15', '2026-08-15 01:00+00', '2026-08-15 02:00+00');
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, prior_status, notes, created_at) values
  (pg_temp.m(90), pg_temp.g(1), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'suspended', '2026-08-15', 'acknowledged', '00000000-0000-0000-0000-0000000005a5', 'on_duty',
   'Auto-filed by roster reseed — floor fixture', '2026-08-15 01:30:00+00');
select is((select min(stat_day)::text || ' ' || max(stat_day)::text || ' ' || count(*) || ' ' || sum(units) from public.v_deployment_stat_events where movement_id = pg_temp.m(90)),
  '2026-08-13 2026-08-15 3 10000', 'a first-run window never reaches before the floor: 3 days from 13 Aug, 10000 units');
select is((select window_start::text from public._deployment_stat_import_windows() where run_day = '2026-08-15' limit 1), '2026-08-13', 'the first window starts at the floor (not run day - 6)');
delete from public.guard_movement_reports where id = pg_temp.m(90);
delete from public.roster_import_runs where run_id = 920001;

-- 9b. the main fixtures
insert into public.roster_import_runs (run_id, run_day, started_at, finished_at) overriding system value values
  (920011, '2026-10-14', '2026-10-14 01:00+00', '2026-10-14 02:00+00'),
  (920012, '2026-10-21', '2026-10-21 01:00+00', '2026-10-21 02:00+00'),
  (920013, '2026-11-03', '2026-11-03 01:00+00', '2026-11-03 02:00+00');
-- import movements (system actor + prefix; the trigger records them and links them to the run whose span contains created_at)
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, expected_return, review_status, submitted_by, reviewed_at, prior_status, notes, created_at)
select pg_temp.m(v.n), pg_temp.g(v.n), 'a7a7a7a7-0000-4000-8000-0000000000b1', v.t, v.eff::date, null, 'acknowledged', '00000000-0000-0000-0000-0000000005a5', v.cr::timestamptz, 'on_duty',
       'Auto-filed by roster reseed — fixture ' || v.n || case when v.n in (4, 5) then '; effective date = sheet AWOL Date' else '' end, v.cr::timestamptz
  from (values (1, 'suspended',           '2026-10-14', '2026-10-14 01:30+00'),
               (2, 'on_sick_leave',       '2026-10-21', '2026-10-21 01:30+00'),
               (3, 'under_investigation', '2026-11-03', '2026-11-03 01:30+00'),
               (4, 'awol_unverified',     '2026-10-16', '2026-10-21 01:31+00'),   -- dated by the sheet's AWOL Date, 5 days before the run (the notes say so, as the reseed writes them)
               (5, 'awol_notice_sent',    '2026-10-17', '2026-10-21 01:32+00'),
               (6, 'awol_unverified',     '2026-10-21', '2026-10-21 01:33+00'),   -- dated by the import itself, no return date
               (7, 'on_emergency_leave',  '2026-10-28', '2026-10-28 03:00+00')) as v(n, t, eff, cr);   -- no run record covers it
-- app-filed movements (a person) and one app-filed awol_unverified keyed on reviewed_at
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, reviewed_at, prior_status, notes) values
  (pg_temp.m(11), pg_temp.g(8),  'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_vacation_leave', '2026-10-12', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-10-12 02:00+00', 'on_duty', 'app-filed leave'),
  (pg_temp.m(12), pg_temp.g(9),  'a7a7a7a7-0000-4000-8000-0000000000b1', 'awol_unverified',   '2026-10-05', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-10-09 03:00+00', 'on_duty', 'app-filed awol'),
  (pg_temp.m(13), pg_temp.g(13), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',     '2026-10-17', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-10-17 02:00+00', 'on_duty', 'exact leave inside the R2 window'),
  (pg_temp.m(14), pg_temp.g(14), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_vacation_leave', '2026-10-10', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-10-10 02:00+00', 'on_duty', 'leave that lapses'),
  -- an assignment order that ACCOUNTS for g17's flip (filed from on_sick_leave onto duty), reviewed 1 minute after it. Back-dated well outside the
  -- 14-day band of the exact-movement-in rule, so only the two-minute rule can hide that return (R1-B2)
  (pg_temp.m(16), pg_temp.g(17), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-09-02', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-10-14 01:41+00', 'on_sick_leave', 'an assignment order reviewed within 2 minutes of the import flip'),
  (pg_temp.m(18), pg_temp.g(18), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_vacation_leave', '2026-09-20', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-09-20 02:00+00', 'on_duty', 'only event of its day');
update public.guard_movement_reports set expected_return = '2026-10-15' where id = pg_temp.m(14);
-- the stale-leave sweep's closing assignment order (system actor, NOT the import prefix, prior_status = on_duty) and a human's exact return.
-- The sweep runs right after the last chunk of the same run, so its order is reviewed within 2 minutes of the import's own audit row (R1-B2).
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, reviewer_id, reviewed_at, prior_status, notes, created_at) values
  (pg_temp.m(15), pg_temp.g(14), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-10-15', 'deployed', '00000000-0000-0000-0000-0000000005a5', '00000000-0000-0000-0000-0000000005a5',
   '2026-10-21 01:27+00', 'on_duty', 'Auto-filed: closes overdue On Vacation Leave (due back 2026-10-15) - guard back on duty per roster import', '2026-10-21 01:27+00'),
  (pg_temp.m(17), pg_temp.g(15), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-10-19', 'deployed', 'a7a7a7a7-0000-4000-8000-0000000000a1', 'a7a7a7a7-0000-4000-8000-0000000000a1',
   '2026-10-19 02:00+00', 'on_sick_leave', 'a person returned this guard', '2026-10-19 02:00+00');
-- a sheet-dated exit with no movement behind it
insert into public.employee_employment_episodes (employee_id, guard_code, start_date, end_date, exit_reason, source) values
  (pg_temp.g(10), 'PGTAP-RIS-10', '2026-01-05', '2026-10-13', 'resigned', 'xls_import');
-- returns to duty: status-audit rows with no actor
insert into public.employees_status_audit (employee_id, old_status, new_status, changed_by, changed_at) values
  (pg_temp.g(11), 'on_sick_leave',     'on_duty', null, '2026-10-14 01:20+00'),   -- R1 return
  (pg_temp.g(12), 'on_vacation_leave', 'on_duty', null, '2026-10-21 01:20+00'),   -- R2 return
  (pg_temp.g(13), 'on_sick_leave',     'on_duty', null, '2026-10-21 01:25+00'),   -- R2 return after an exact leave on 17 Oct
  (pg_temp.g(14), 'on_vacation_leave', 'on_duty', null, '2026-10-21 01:26+00'),   -- R2 return, closed afterwards by the stale-leave sweep
  (pg_temp.g(15), 'on_sick_leave',     'on_duty', null, '2026-10-21 01:27+00'),   -- R2 return the guard already has as an exact movement-in
  (pg_temp.g(16), 'on_sick_leave',     'on_duty', null, '2026-10-18 05:00+00'),   -- outside every run span
  (pg_temp.g(17), 'on_sick_leave',     'on_duty', null, '2026-10-14 01:40+00');   -- an assignment order accounting for it was reviewed 1 minute later

-- ---- the expansion ----
select is((select count(*)::int from public.roster_import_movements), 7, 'fixture check: the trigger recorded the 7 import movements');
select is((select count(*)::int from public.roster_import_movements where run_id is null), 1, 'fixture check: only the 28 Oct movement has no run record');
select is((select count(*)::int from public.v_deployment_stat_events where event_source = 'import' and movement_id is not null and estimated), 34,
  'rows of the estimated import movements: m1 7 days, m2 7, m3 6, m6 7, m7 7');
select is((select count(distinct event_key)::int from public._deployment_stat_event_rows(null, null) where estimated), 9,
  '9 estimated events: 5 import movements (m1 m2 m3 m6 m7) and 4 returns (g11 g12 g13 g14)');
select is((select count(*)::int from (select event_key from public._deployment_stat_event_rows(null, null) where estimated group by event_key having sum(units) <> 10000) x), 0,
  'every estimated event sums to exactly 10000 units');
select is((select string_agg(stat_day::text || ':' || units, ' ' order by stat_day) from public.v_deployment_stat_events where movement_id = pg_temp.m(1)),
  '2026-10-08:1429 2026-10-09:1429 2026-10-10:1429 2026-10-11:1429 2026-10-12:1428 2026-10-13:1428 2026-10-14:1428',
  'an import movement is spread over its run window: floor(10000/7) per day, the remainder on the first days');
select is((select count(*)::int from public.v_deployment_stat_events where movement_id = pg_temp.m(1) and not estimated), 0,
  'an import movement is not also counted exactly on its run day');
select is((select string_agg(stat_day::text, ' ' order by stat_day) from public.v_deployment_stat_events where movement_id = pg_temp.m(3) and stat_day >= '2026-10-31') || ' / '
          || (select sum(units) from public.v_deployment_stat_events where movement_id = pg_temp.m(3) and stat_day < '2026-11-01') || ' / '
          || (select sum(units) from public.v_deployment_stat_events where movement_id = pg_temp.m(3) and stat_day >= '2026-11-01'),
  '2026-10-31 2026-11-01 2026-11-02 2026-11-03 / 5001 / 4999', 'a window that crosses a month boundary splits exactly: 5001 + 4999 = 10000 (28 Oct run -> 3 Nov)');
select is((select string_agg(distinct import_run_day::text, ' ') || ' ' || count(*) || ' ' || min(stat_day) || ' ' || max(stat_day) from public.v_deployment_stat_events where movement_id = pg_temp.m(7)),
  '2026-10-28 7 2026-10-22 2026-10-28', 'an import movement with no run record still spreads through its implicit run (22-28 Oct)');
select is((select stat_day::text || ' ' || estimated::text || ' ' || units from public.v_deployment_stat_events where movement_id = pg_temp.m(4)),
  '2026-10-16 false 10000', 'an import awol_unverified dated by the sheet''s AWOL Date counts exactly on that date (not on reviewed_at = the run day)');
select is((select stat_day::text || ' ' || estimated::text from public.v_deployment_stat_events where movement_id = pg_temp.m(5)),
  '2026-10-17 false', 'an import awol_notice_sent dated 4 days before its run counts exactly on that date');
select is((select count(*)::int from public.v_deployment_stat_events where movement_id in (pg_temp.m(4), pg_temp.m(5)) and stat_day = '2026-10-21'), 0, 'and neither lands on the run day');
select is((select count(*)::int || ' ' || bool_and(estimated)::text from public.v_deployment_stat_events where movement_id = pg_temp.m(6)), '7 true',
  'an import awol_unverified dated by the import with no return date is estimated (spread)');
select is((select stat_day::text from public.v_deployment_stat_events where movement_id = pg_temp.m(12)), '2026-10-09', 'an app-filed awol_unverified keeps its reviewed_at key (9 Oct)');
select is((select event_source || ' ' || stat_day::text || ' ' || units from public.v_deployment_stat_events where guard_id = pg_temp.g(10)), 'sheet_exit 2026-10-13 10000', 'a sheet-dated exit counts exactly on its end date');
select is((select string_agg(stat_day::text || ':' || units, ' ' order by stat_day) from public.v_deployment_stat_events where event_source = 'import' and guard_id = pg_temp.g(13)),
  '2026-10-18:2500 2026-10-19:2500 2026-10-20:2500 2026-10-21:2500', 'a return after an exact leave is spread only over the days after that leave (17 Oct), never before it');
select is((select sum(units)::int from public.v_deployment_stat_events where guard_id = pg_temp.g(14) and target_status in ('on_duty', 'borrowed') and prior_status not in ('on_duty', 'borrowed')), 10000,
  'a stale-leave-sweep return counts once, even though the sweep''s order is reviewed 1 minute after the audit row: the order (prior_status on_duty) is no movement-in and does not account for the flip, the import return is (R1-B2)');
select is((select count(*)::int from public.v_deployment_stat_events where event_source = 'import' and guard_id = pg_temp.g(15)), 0,
  'a return the guard already has as an exact movement-in (same status left, within the window) is not counted again');
select is((select count(*)::int from public.v_deployment_stat_events where guard_id = pg_temp.g(16)), 0, 'a no-actor audit row outside every run span is not a return');
select is((select count(*)::int from public.v_deployment_stat_events where event_source = 'import' and guard_id = pg_temp.g(17)), 0, 'a return that a movement reviewed within 2 minutes accounts for (same status left, onto duty) is not an unfiled import return');
select is((select count(*)::int from public.deployment_stat_events_for_day('2026-10-12')) || ' ' || (select count(*)::int from public.v_deployment_stat_events where stat_day = '2026-10-12'),
  (select count(*)::int || ' ' || count(*)::int from public.v_deployment_stat_events where stat_day = '2026-10-12'), 'the day helper returns exactly the view''s rows for that day');

-- ---- compute_deployment_stats over the whole fixture range ----
select lives_ok($$ select public.compute_deployment_stats(d::date) from generate_series('2026-10-08'::date, '2026-11-05'::date, '1 day') d $$,
  'compute_deployment_stats runs for every day of the fixture range (quiet days and other-types-only days included)');
select is((select value::text || ' ' || estimated::text from public.deployment_stat_daily where day = '2026-10-12' and metric_key = 'movement_out' and dim = 'on_vacation_leave' and source = 'app'),
  '1.0000 0.0000', 'an app-filed movement counts 1 with estimated = 0');
select is((select value::text || ' ' || estimated::text from public.deployment_stat_daily where day = '2026-10-12' and metric_key = 'movement_out' and dim = 'total' and source = 'app'),
  '1.1428 0.1428', 'movement_out total = the exact leave + the import suspension''s share of that day');
select is((select value::text || ' ' || estimated::text from public.deployment_stat_daily where day = '2026-10-12' and metric_key = 'movement_in' and dim = 'on_sick_leave' and source = 'app'),
  '0.1428 0.1428', 'an import return lands in movement_in (by the status left) as an estimate');
select is((select value::text || ' ' || estimated::text from public.deployment_stat_daily where day = '2026-10-17' and metric_key = 'awol_notice' and dim = '1st' and source = 'app'),
  '1.0000 0.0000', 'the AWOL-dated import notice counts exactly on its date in the statistics');
select is((select sum(value) filter (where day < '2026-11-01')::text || ' ' || sum(value) filter (where day >= '2026-11-01')::text from public.deployment_stat_daily
            where metric_key = 'under_investigation' and dim = 'total' and source = 'app' and day between '2026-10-08' and '2026-11-05'),
  '0.5001 0.4999', 'the month totals of a window that crosses a month boundary are exact');
select is((select count(*)::int from (select day, metric_key from public.deployment_stat_daily
            where source = 'app' and day between '2026-10-08' and '2026-11-05' and metric_key in ('movement_out', 'movement_in', 'status_change_unfiled')
            group by day, metric_key
            having coalesce(sum(value) filter (where dim = 'total'), 0) <> coalesce(sum(value) filter (where dim <> 'total'), 0)
                or coalesce(sum(estimated) filter (where dim = 'total'), 0) <> coalesce(sum(estimated) filter (where dim <> 'total'), 0)) x), 0,
  'dims sum exactly to their totals (value and estimated) on every day');
select is((select count(*)::int from public.deployment_stat_daily where estimated > greatest(value, 0) or estimated < 0), 0, 'estimated <= greatest(value, 0) on every row');
select is((select count(*)::int from public.deployment_stat_daily where source = 'app' and day between '2026-10-08' and '2026-11-05' and metric_key in ('resigned', 'suspension', 'backout', 'movement_in', 'movement_out') and value is null), 0,
  'no NULL value on any day');

-- quiet days: 5 Nov (no import run on or after it), 15 Sep (before the first window), 12 Aug (before the floor)
select lives_ok($$ select public.compute_deployment_stats('2026-11-05'), public.compute_deployment_stats('2026-09-15'), public.compute_deployment_stats('2026-08-12') $$, 'compute runs on quiet days');
select is((select count(*)::int || ' ' || sum(value)::text || ' ' || sum(estimated)::text from public.deployment_stat_daily
            where day = '2026-11-05' and source = 'app' and (metric_key in ('resigned', 'dismissed', 'awol_notice', 'suspension', 'under_investigation', 'deceased', 'backout', 'movement_in', 'movement_out', 'status_change_unfiled', 'accessibility_filed'))),
  '15 0.0000 0.0000', 'a quiet day after the floor writes every section-1 metric, status_change_unfiled and accessibility_filed as 0 (15 rows)');
select is((select count(*)::int from public.deployment_stat_daily where day = '2026-11-05' and source = 'app' and metric_key = 'warning'), 0, 'a quiet day writes no warning row (the app captures none)');
select is((select awaiting::text || ' ' || coalesce(run_day::text, 'null') from public.deployment_stat_import_state where day = '2026-11-05'), 'true null',
  'a day no import run covers yet is marked awaiting');
select is((select count(*)::int || ' ' || sum(value)::text from public.deployment_stat_daily where day = '2026-09-15' and source = 'app' and metric_key = 'movement_out'), '1 0.0000', 'a quiet day before the first window also writes zeros');
select is((select awaiting::text || ' ' || coalesce(run_day::text, 'null') || ' ' || coalesce(window_start::text, 'null') from public.deployment_stat_import_state where day = '2026-09-15'), 'false null null',
  'a day before the first import window is not awaiting (no import covers it, none will): run_day NULL');
select is((select count(*)::int from public.deployment_stat_daily where day = '2026-08-12' and source = 'app') || ' ' || (select count(*)::int from public.deployment_stat_import_state where day = '2026-08-12'), '0 0',
  'a day before the floor with no events writes nothing, not even an import-state row');
select lives_ok($$ select public.compute_deployment_stats('2026-09-20') $$, 'a day with a single unrelated event type computes');
select is((select count(*)::int || ' ' || sum(value)::text from public.deployment_stat_daily where day = '2026-09-20' and source = 'app' and metric_key in ('resigned', 'dismissed', 'awol_notice', 'suspension', 'under_investigation', 'deceased', 'backout')),
  '11 0.0000', 'a day with only an unrelated event type writes the 11 scalar rows as 0 (no NULL)');
select is((select value::text from public.deployment_stat_daily where day = '2026-09-20' and source = 'app' and metric_key = 'movement_out' and dim = 'total'), '1.0000', 'and counts that event');

-- import state
select is((select awaiting::text || ' ' || run_day || ' ' || window_start || ' ' || batch_events || ' ' || batch_returns from public.deployment_stat_import_state where day = '2026-10-12'),
  'false 2026-10-14 2026-10-08 1 1', 'import state of a day in the first window: its run day, window start, 1 spread movement and 1 spread return');
select is((select awaiting::text || ' ' || run_day || ' ' || window_start || ' ' || batch_events || ' ' || batch_returns from public.deployment_stat_import_state where day = '2026-10-20'),
  'false 2026-10-21 2026-10-15 2 3', 'import state of a day in the second window: the AWOL-dated movements and the dropped returns are not in the batch counts');
select is((select count(*)::int from public.deployment_stat_import_state where day between '2026-10-08' and '2026-11-05'), 29, 'one import-state row per computed day');

-- ---- edits: provenance never moves a movement, a date edit makes it exact ----
insert into t_ris select 'm2_rows', (select string_agg(stat_day::text || ':' || units, ' ' order by stat_day) from public.v_deployment_stat_events where movement_id = pg_temp.m(2));
update public.guard_movement_reports set notes = 'edited by a person' where id = pg_temp.m(2);
select is((select string_agg(stat_day::text || ':' || units, ' ' order by stat_day) from public.v_deployment_stat_events where movement_id = pg_temp.m(2)), (select v from t_ris where k = 'm2_rows'),
  'editing an import movement''s notes changes nothing');
update public.guard_movement_reports set effective_date = '2026-10-10' where id = pg_temp.m(1);
select is((select stat_day::text || ' ' || estimated::text || ' ' || units from public.v_deployment_stat_events where movement_id = pg_temp.m(1)), '2026-10-10 false 10000',
  'editing an import movement''s date makes it exact on the new date');
update public.guard_movement_reports set expected_return = '2026-10-23' where id = pg_temp.m(6);
select is((select stat_day::text || ' ' || estimated::text || ' ' || units from public.v_deployment_stat_events where movement_id = pg_temp.m(6)), '2026-10-24 false 10000',
  'an import awol_unverified with an added expected_return is exact on expected_return + 1');

-- ---- a sheet AWOL Date that equals the run day is exact, not spread (roster_import_movements.sheet_dated) ----
-- m20 carries the reseed's sheet-dated suffix and its effective_date IS the R2 run day; m21 is the same without the suffix (dated by the import).
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, expected_return, review_status, submitted_by, reviewed_at, prior_status, notes, created_at) values
  (pg_temp.m(20), pg_temp.g(19), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'awol_unverified', '2026-10-21', null, 'acknowledged', '00000000-0000-0000-0000-0000000005a5', '2026-10-21 01:34+00', 'on_duty',
   'Auto-filed by roster reseed — sheet moved status on_duty → awol_unverified; effective date = sheet AWOL Date', '2026-10-21 01:34+00'),
  (pg_temp.m(21), pg_temp.g(20), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'awol_unverified', '2026-10-21', null, 'acknowledged', '00000000-0000-0000-0000-0000000005a5', '2026-10-21 01:35+00', 'on_duty',
   'Auto-filed by roster reseed — sheet moved status on_duty → awol_unverified; sheet carries no dates, effective date = reseed run date', '2026-10-21 01:35+00');
select is((select sheet_dated from public.roster_import_movements where movement_id = pg_temp.m(20)), true,
  'a movement whose notes end "; effective date = sheet AWOL Date" is recorded sheet_dated');
select is((select string_agg(movement_id::text, ',' order by movement_id) from public.roster_import_movements where sheet_dated),
  pg_temp.m(4)::text || ',' || pg_temp.m(5)::text || ',' || pg_temp.m(20)::text,
  'sheet_dated is set only for the three AWOL movements the import dated by the sheet (m4, m5, m20) and false for the others (run-dated ones, the no-dates wording)');
select is((select count(*)::int || ' ' || string_agg(stat_day::text || ' ' || estimated::text || ' ' || units, ',') from public.v_deployment_stat_events where movement_id = pg_temp.m(20)), '1 2026-10-21 false 10000',
  'a sheet-dated import movement whose AWOL Date is the run day counts exactly on that day (one row, 10000 units)');
select is((select count(*)::int || ' ' || bool_and(estimated)::text from public.v_deployment_stat_events where movement_id = pg_temp.m(21)), '7 true',
  'control: the same movement without the sheet-dated suffix is spread over the run window');
select lives_ok($$ select public.compute_deployment_stats('2026-10-21') $$, 'compute_deployment_stats runs for the run day');
select is((select value::text || ' ' || estimated::text from public.deployment_stat_daily where day = '2026-10-21' and metric_key = 'movement_out' and dim = 'awol_unverified' and source = 'app'),
  '1.1428 0.1428', 'on the run day the sheet-dated movement adds a whole 1 (exact) and the run-dated one only its 0.1428 share');
update public.guard_movement_reports set notes = notes || '; effective date = sheet AWOL Date' where id = pg_temp.m(21);
update public.guard_movement_reports set notes = 'edited by a person' where id = pg_temp.m(20);
select is((select (select sheet_dated from public.roster_import_movements where movement_id = pg_temp.m(21)) || ' ' || (select sheet_dated from public.roster_import_movements where movement_id = pg_temp.m(20))), 'false true',
  'sheet_dated is an insert-time snapshot: editing the notes later neither sets nor clears it');
select is((select count(*)::int || ' ' || bool_and(estimated)::text from public.v_deployment_stat_events where movement_id = pg_temp.m(21)) || ' / ' || (select count(*)::int from public.v_deployment_stat_events where movement_id = pg_temp.m(20) and not estimated),
  '7 true / 1', 'and so the edited movements keep counting the way they were filed');

-- ---- R1-B3: a chunk committed after Manila midnight files run day + 1; the movement is still dated by the import ----
-- The import takes its date per chunk transaction while the run keeps the day it began on, so effective_date = run day + 1 here.
-- Compared with the date the import WROTE (import_effective_date) it is untouched, so it is spread over the run's window; compared
-- with the run day it would look re-dated and count as an exact spike on the 11th.
insert into public.roster_import_runs (run_id, run_day, started_at, finished_at) overriding system value values (920031, '2026-11-10', '2026-11-10 15:50+00', '2026-11-10 17:00+00');
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, expected_return, review_status, submitted_by, reviewed_at, prior_status, notes, created_at) values
  (pg_temp.m(31), pg_temp.g(21), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'suspended', '2026-11-11', null, 'acknowledged', '00000000-0000-0000-0000-0000000005a5', '2026-11-10 16:10+00', 'on_duty',
   'Auto-filed by roster reseed — chunk committed after Manila midnight', '2026-11-10 16:10+00');
select is((select run_day::text || ' ' || import_effective_date::text || ' ' || (run_id = 920031)::text from public.roster_import_movements where movement_id = pg_temp.m(31)),
  '2026-11-10 2026-11-11 true', 'the recorder keeps the run''s day (10th) and the date the import wrote (11th) apart');
select is((select count(*)::int || ' ' || bool_and(estimated)::text || ' ' || sum(units) || ' ' || min(stat_day) || ' ' || max(stat_day) from public.v_deployment_stat_events where movement_id = pg_temp.m(31)),
  '7 true 10000 2026-11-04 2026-11-10', 'a movement filed after midnight (effective_date = run day + 1) is still spread over the run window, not an exact event on the 11th');
update public.guard_movement_reports set effective_date = '2026-11-12' where id = pg_temp.m(31);
select is((select stat_day::text || ' ' || estimated::text || ' ' || units from public.v_deployment_stat_events where movement_id = pg_temp.m(31)), '2026-11-12 false 10000',
  'and a person re-dating it afterwards still makes it exact on the new date');

-- ---- R1-B1: a failed import run is not a window boundary ----
-- ok run on 1 Dec; a run on 5 Dec FAILED after its first chunk (that chunk committed: a movement and a return inside its span); the retry
-- runs on 8 Dec. Before the retry nothing counts the failed run's work and its days stay awaiting; after it, the retry's window reaches
-- back to the day after the last SUCCESSFUL run (2 Dec), not to the day after the failed one (6 Dec).
insert into public.roster_import_runs (run_id, run_day, started_at, finished_at, ok) overriding system value values
  (920041, '2026-12-01', '2026-12-01 01:00+00', '2026-12-01 02:00+00', true),
  (920042, '2026-12-05', '2026-12-05 01:00+00', '2026-12-05 02:00+00', false);
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, expected_return, review_status, submitted_by, reviewed_at, prior_status, notes, created_at) values
  (pg_temp.m(32), pg_temp.g(22), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave', '2026-12-05', null, 'acknowledged', '00000000-0000-0000-0000-0000000005a5', '2026-12-05 01:30+00', 'on_duty',
   'Auto-filed by roster reseed — first chunk of the run that failed', '2026-12-05 01:30+00');
insert into public.employees_status_audit (employee_id, old_status, new_status, changed_by, changed_at) values
  (pg_temp.g(23), 'on_vacation_leave', 'on_duty', null, '2026-12-05 01:20+00');   -- a return inside the failed run's span
select is((select (run_id = 920042)::text from public.roster_import_movements where movement_id = pg_temp.m(32)), 'true', 'fixture check: the failed run''s movement is linked to the failed run');
select is((select count(*)::int || ' ' || (select count(*)::int from public.roster_import_runs where run_id = 920042 and not ok)
             from public._deployment_stat_import_windows() where run_day = '2026-12-05'), '0 1',
  'a failed run is not a run day (the row is kept for audit)');
select is((select string_agg(run_day::text, ',' order by run_day) from (select distinct run_day from public._deployment_stat_import_windows() where run_day >= '2026-12-01') x), '2026-12-01',
  'the only run day in December so far is the successful one');
select is((select count(*)::int from public.v_deployment_stat_events where movement_id = pg_temp.m(32) or guard_id = pg_temp.g(23)), 0,
  'while no successful run follows, the failed run''s movement and return count for nothing yet (neither exact nor spread)');
select lives_ok($$ select public.compute_deployment_stats('2026-12-06') $$, 'compute runs for a day after the failed run');
select is((select awaiting::text || ' ' || coalesce(run_day::text, 'null') from public.deployment_stat_import_state where day = '2026-12-06'), 'true null',
  'a day after a failed run stays awaiting: the failed run covered nothing');
insert into public.roster_import_runs (run_id, run_day, started_at, finished_at) overriding system value values (920043, '2026-12-08', '2026-12-08 01:00+00', '2026-12-08 02:00+00');
select is((select window_start::text from public._deployment_stat_import_windows() where run_day = '2026-12-08' limit 1), '2026-12-02',
  'the retry''s window starts the day after the last SUCCESSFUL run (2 Dec), not after the failed one');
select is((select count(*)::int || ' ' || sum(units) || ' ' || min(stat_day) || ' ' || max(stat_day) || ' ' || bool_and(estimated)::text from public.v_deployment_stat_events where movement_id = pg_temp.m(32)),
  '7 10000 2026-12-02 2026-12-08 true', 'the failed run''s movement is spread over the retry''s full window');
select is((select count(*)::int || ' ' || sum(units) || ' ' || min(stat_day) || ' ' || max(stat_day) from public.v_deployment_stat_events where guard_id = pg_temp.g(23) and event_source = 'import'),
  '7 10000 2026-12-02 2026-12-08', 'and so is the return recorded inside the failed run''s span');
select lives_ok($$ select public.compute_deployment_stats('2026-12-06') $$, 'compute runs again for the day');
select is((select awaiting::text || ' ' || run_day || ' ' || window_start || ' ' || batch_events || ' ' || batch_returns from public.deployment_stat_import_state where day = '2026-12-06'),
  'false 2026-12-08 2026-12-02 1 1', 'once the retry has run the day is covered by it, and the retry''s batch includes what the failed run filed');

-- ---- R1-B2 / R1-B4: one run on 22 Dec (window 9 - 22 Dec) with three guards ----
insert into public.roster_import_runs (run_id, run_day, started_at, finished_at) overriding system value values (920051, '2026-12-22', '2026-12-22 01:00+00', '2026-12-22 02:00+00');
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, reviewed_at, prior_status, notes) values
  -- g24: a suspension reviewed 1 minute after the flip - it does NOT account for on_sick_leave -> on_duty (back-dated before the window)
  (pg_temp.m(34), pg_temp.g(24), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'suspended',        '2026-11-20', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 01:16+00', 'on_duty',       'a suspension reviewed within 2 minutes of an unrelated flip'),
  -- g25: exact return on 2 Dec (from sick leave), exact sick leave on 14 Dec, import return on 22 Dec -> two leave cycles
  (pg_temp.m(35), pg_temp.g(25), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-02', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-02 02:00+00', 'on_sick_leave', 'exact return, first leave'),
  (pg_temp.m(36), pg_temp.g(25), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-14', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-14 02:00+00', 'on_duty',       'exact leave, second leave'),
  -- g26: exact sick leave on 10 Dec, exact return on 18 Dec, and the import ALSO sees the return on 22 Dec -> the same leave cycle
  (pg_temp.m(37), pg_temp.g(26), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-10', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-10 02:00+00', 'on_duty',       'exact leave'),
  (pg_temp.m(38), pg_temp.g(26), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-18', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-18 02:00+00', 'on_sick_leave', 'exact return of the same leave');
insert into public.employees_status_audit (employee_id, old_status, new_status, changed_by, changed_at) values
  (pg_temp.g(24), 'on_sick_leave', 'on_duty', null, '2026-12-22 01:15+00'),
  (pg_temp.g(25), 'on_sick_leave', 'on_duty', null, '2026-12-22 01:17+00'),
  (pg_temp.g(26), 'on_sick_leave', 'on_duty', null, '2026-12-22 01:18+00');
select is((select count(*)::int || ' ' || sum(units) || ' ' || min(stat_day) || ' ' || max(stat_day) from public.v_deployment_stat_events where guard_id = pg_temp.g(24) and event_source = 'import'),
  '14 10000 2026-12-09 2026-12-22', 'R1-B2: a movement within 2 minutes that does not account for the flip (a suspension, not a return) does not hide the import return');
select is((select count(*)::int || ' ' || sum(units) || ' ' || min(stat_day) || ' ' || max(stat_day) from public.v_deployment_stat_events where guard_id = pg_temp.g(25) and event_source = 'import'),
  '8 10000 2026-12-15 2026-12-22', 'R1-B4: an exact return in an earlier leave cycle (2 Dec) does not hide the import return of a later leave (spread from the day after the exact leave of 14 Dec)');
select is((select count(*)::int from public.v_deployment_stat_events where guard_id = pg_temp.g(26) and event_source = 'import'), 0,
  'R1-B4 control: an exact return in the SAME leave cycle still hides the import return (counted once, as an exact movement-in)');

-- ---- R2-B2 / R2-F1: the return dedup is bounded to ONE leave cycle in both directions and sees import-filed leaves ----
-- Same run (22 Dec, window 9 - 22 Dec). The movement-in that hides an import return must belong to the audit's own leave cycle: no
-- out-movement of the guard - exact OR filed by an import - may lie between it and the audit's day, before it or after it.
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, reviewed_at, prior_status, notes) values
  -- g27 (R2-F1): exact return on 2 Dec, then the IMPORT files a sick leave on 8 Dec (run 920043, below), import return on 22 Dec
  (pg_temp.m(39), pg_temp.g(27), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-02', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-02 02:00+00', 'on_sick_leave', 'exact return, first leave'),
  -- g28 (R2-B2): the import return on 22 Dec, then an exact leave on 24 Dec and its exact return on 28 Dec (a LATER cycle)
  (pg_temp.m(41), pg_temp.g(28), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-24', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-24 02:00+00', 'on_duty',       'exact leave after the import return'),
  (pg_temp.m(42), pg_temp.g(28), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-28', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-28 02:00+00', 'on_sick_leave', 'exact return of the later leave'),
  -- g29 (control): exact sick leave on 10 Dec, import return on 22 Dec, the exact return of the SAME leave only on 24 Dec -> one return
  (pg_temp.m(43), pg_temp.g(29), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-10', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-10 02:00+00', 'on_duty',       'exact leave'),
  (pg_temp.m(44), pg_temp.g(29), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-24', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-24 02:00+00', 'on_sick_leave', 'exact return of the same leave, dated after the import saw it');
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, expected_return, review_status, submitted_by, reviewed_at, prior_status, notes, created_at) values
  (pg_temp.m(40), pg_temp.g(27), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave', '2026-12-08', null, 'acknowledged', '00000000-0000-0000-0000-0000000005a5', '2026-12-08 01:30+00', 'on_duty',
   'Auto-filed by roster reseed — sick leave of the 8 Dec run', '2026-12-08 01:30+00');
insert into public.employees_status_audit (employee_id, old_status, new_status, changed_by, changed_at) values
  (pg_temp.g(27), 'on_sick_leave', 'on_duty', null, '2026-12-22 01:19+00'),
  (pg_temp.g(28), 'on_sick_leave', 'on_duty', null, '2026-12-22 01:20+00'),
  (pg_temp.g(29), 'on_sick_leave', 'on_duty', null, '2026-12-22 01:21+00');
select is((select (run_id = 920043)::text || ' ' || (not sheet_dated)::text from public.roster_import_movements where movement_id = pg_temp.m(40)), 'true true',
  'fixture check: the 8 Dec sick leave is filed by the 8 Dec import run and still dated by it');
select is((select count(*)::int || ' ' || sum(units) || ' ' || min(stat_day) || ' ' || max(stat_day) from public.v_deployment_stat_events where guard_id = pg_temp.g(27) and event_source = 'import' and movement_id is null),
  '14 10000 2026-12-09 2026-12-22', 'R2-F1: an import-filed leave (8 Dec) separates the leave cycles: the exact return of 2 Dec does not hide the 22 Dec import return');
select is((select count(*)::int || ' ' || sum(units) || ' ' || min(stat_day) || ' ' || max(stat_day) from public.v_deployment_stat_events where guard_id = pg_temp.g(28) and event_source = 'import'),
  '14 10000 2026-12-09 2026-12-22', 'R2-B2: an exact return of a LATER leave (leave 24 Dec, return 28 Dec) does not hide the 22 Dec import return');
select is((select count(*)::int from public.v_deployment_stat_events where guard_id = pg_temp.g(29) and event_source = 'import'), 0,
  'R2 control: an exact return of the SAME leave dated after the audit (no leave in between) still hides the import return');

-- ---- R3-B1 / R4-B1: on the audit's day the MOMENT the out-movement changed the guard's status orders it against the import return ----
-- Same run again (22 Dec, window 9 - 22 Dec). Every import-return audit row below is the import's 09:2x - 09:3x (Manila) return from sick
-- leave; the day-only bound could not tell a leave applied before that return (the leave it closes) from one applied after it (a new
-- leave, a new cycle). The moment comes from the IMMUTABLE guard_movement_audit entry that applied the leave (the latest entry that left
-- the movement applied from a state that was not; see the tripwire at the top of this section) - never from reviewed_at, which the app
-- re-stamps on every acknowledged <-> flagged move (R4-B1), and never from the guard's employees_status_audit, which is not tied to a
-- movement (R4 recheck). No such entry = no known moment: the date-only rule, nothing invented (the reviewed_at of those leaves is
-- deliberately set to a time that WOULD read as "after" if it were used). The exact movement-in of the fixtures below (the 15 / 28 Dec
-- assignment orders) has no audit entry either, so it stays a date there: an out-movement dated its day is before it. An exact movement-in
-- WITH an entry is a moment too (R5-B1, see the g51 - g59 block after the R4 recheck).
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, reviewed_at, prior_status, notes, created_at) values
  -- g31 (the finding): a NEW sick leave is applied the afternoon of the import return (14:00 Manila), its exact return comes on 28 Dec -> two cycles
  (pg_temp.m(60), pg_temp.g(31), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-22', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 06:00+00', 'on_duty',       'new leave, applied after the import return', '2026-12-22 05:30+00'),
  (pg_temp.m(61), pg_temp.g(31), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-28', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-28 02:00+00', 'on_sick_leave', 'exact return of the new leave',               '2026-12-28 01:00+00'),
  -- g32 (control): the leave is applied the same morning BEFORE the import return (08:30 Manila) - the leave the return closes -> one cycle
  (pg_temp.m(62), pg_temp.g(32), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-22', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 00:30+00', 'on_duty',       'leave applied before the import return',     '2026-12-22 00:00+00'),
  (pg_temp.m(63), pg_temp.g(32), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-28', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-28 02:00+00', 'on_sick_leave', 'exact return of the same leave',              '2026-12-28 01:00+00'),
  -- g33 (mirror, control): exact return on 15 Dec, a leave applied the morning of 22 Dec BEFORE the import return -> it separates the cycles
  (pg_temp.m(64), pg_temp.g(33), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-15', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-15 02:00+00', 'on_sick_leave', 'exact return, first leave',                  '2026-12-15 01:00+00'),
  (pg_temp.m(65), pg_temp.g(33), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-22', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 00:30+00', 'on_duty',       'second leave, applied before the import return', '2026-12-22 00:00+00'),
  -- g34 (mirror): exact return on 15 Dec, a leave applied the afternoon of 22 Dec AFTER the import return -> not between 15 Dec and the return
  (pg_temp.m(66), pg_temp.g(34), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-15', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-15 02:00+00', 'on_sick_leave', 'exact return, first leave',                  '2026-12-15 01:00+00'),
  (pg_temp.m(67), pg_temp.g(34), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-22', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 06:00+00', 'on_duty',       'leave applied after the import return',      '2026-12-22 05:30+00'),
  -- g35 (unknown moment, later exact return): no audit entry applied the leave -> the date-only rule, whatever its reviewed_at (14:00, "after") says
  (pg_temp.m(68), pg_temp.g(35), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-22', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 06:00+00', 'on_duty',       'leave with no audit entry',                '2026-12-22 00:00+00'),
  (pg_temp.m(69), pg_temp.g(35), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-28', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-28 02:00+00', 'on_sick_leave', 'exact return of the same leave',              '2026-12-28 01:00+00'),
  -- g36 (unknown moment, earlier exact return): no audit entry -> date-only: dated the audit's day, so it still separates 15 Dec from the return
  (pg_temp.m(70), pg_temp.g(36), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-15', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-15 02:00+00', 'on_sick_leave', 'exact return, first leave',                  '2026-12-15 01:00+00'),
  (pg_temp.m(71), pg_temp.g(36), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-22', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 06:00+00', 'on_duty',       'leave with no audit entry',                '2026-12-22 00:00+00');
insert into public.employees_status_audit (employee_id, old_status, new_status, changed_by, changed_at) values
  (pg_temp.g(31), 'on_sick_leave', 'on_duty', null, '2026-12-22 01:22+00'),
  (pg_temp.g(32), 'on_sick_leave', 'on_duty', null, '2026-12-22 01:23+00'),
  (pg_temp.g(33), 'on_sick_leave', 'on_duty', null, '2026-12-22 01:24+00'),
  (pg_temp.g(34), 'on_sick_leave', 'on_duty', null, '2026-12-22 01:25+00'),
  (pg_temp.g(35), 'on_sick_leave', 'on_duty', null, '2026-12-22 01:26+00'),
  (pg_temp.g(36), 'on_sick_leave', 'on_duty', null, '2026-12-22 01:27+00');
-- the entries that APPLIED the leaves of g31 - g34 (an admin's review: pending -> acknowledged)
select pg_temp.ga(pg_temp.m(60), 'update', 'pending', 'acknowledged', '2026-12-22 06:00+00');
select pg_temp.ga(pg_temp.m(62), 'update', 'pending', 'acknowledged', '2026-12-22 00:30+00');
select pg_temp.ga(pg_temp.m(65), 'update', 'pending', 'acknowledged', '2026-12-22 00:30+00');
select pg_temp.ga(pg_temp.m(67), 'update', 'pending', 'acknowledged', '2026-12-22 06:00+00');
select is((select count(*)::int || ' ' || sum(units) || ' ' || min(stat_day) || ' ' || max(stat_day) from public.v_deployment_stat_events where guard_id = pg_temp.g(31) and event_source = 'import'),
  '1 10000 2026-12-22 2026-12-22', 'R3-B1: a leave that starts the afternoon of the import return separates the cycles: the 22 Dec import return is counted (on its day, after the new leave)');
select is((select count(*)::int || ' ' || sum(units) || ' ' || min(stat_day) from public.v_deployment_stat_events where movement_id = pg_temp.m(61)),
  '1 10000 2026-12-28', 'R3-B1: and the 28 Dec exact return of the new leave is counted too (two movement-ins, two cycles)');
select is((select count(*)::int from public.v_deployment_stat_events where guard_id = pg_temp.g(32) and event_source = 'import')
          || ' ' || (select count(*)::int from public.v_deployment_stat_events where movement_id = pg_temp.m(63)), '0 1',
  'R3-B1 control: a leave filed the same day BEFORE the import return is the leave it closes: the 28 Dec exact return still hides the import return (counted once)');
select is((select count(*)::int || ' ' || sum(units) || ' ' || min(stat_day) || ' ' || max(stat_day) from public.v_deployment_stat_events where guard_id = pg_temp.g(33) and event_source = 'import'),
  '1 10000 2026-12-22 2026-12-22', 'R3-B1 mirror control: an earlier exact return (15 Dec) and a leave filed the same day BEFORE the import return are two cycles: the import return is counted');
select is((select count(*)::int from public.v_deployment_stat_events where guard_id = pg_temp.g(34) and event_source = 'import')
          || ' ' || (select count(*)::int from public.v_deployment_stat_events where movement_id = pg_temp.m(66)), '0 1',
  'R3-B1 mirror: a leave filed the same day AFTER the import return does not lie between an earlier exact return (15 Dec) and it: the exact return hides the import return');
select is((select count(*)::int from public.v_deployment_stat_events where guard_id = pg_temp.g(35) and event_source = 'import')
          || ' ' || (select count(*)::int from public.v_deployment_stat_events where movement_id = pg_temp.m(69)), '0 1',
  'R3-B1 unknown moment: a same-day leave with no audit entry falls back to the date-only rule (reviewed_at is ignored): the later exact return still hides the import return');
select is((select count(*)::int || ' ' || sum(units) || ' ' || min(stat_day) || ' ' || max(stat_day) from public.v_deployment_stat_events where guard_id = pg_temp.g(36) and event_source = 'import'),
  '1 10000 2026-12-22 2026-12-22', 'R3-B1 unknown moment, mirror: a same-day leave with no audit entry falls back to the date-only rule: it still separates the earlier exact return (15 Dec) from the import return');

-- ---- R4-B1 / R4-F1: the moment is the audit entry's, so a review-only re-stamp and a back-dated effective date cannot move it ----
-- Same run (22 Dec). A flag/acknowledge move re-stamps reviewed_at without touching employees.status (lib/movements/status-transitions.ts),
-- so the leave below is acknowledged at 08:30 (Manila), the import returns the guard at 09:2x/09:3x and the leave is flagged at 14:00.
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, reviewed_at, prior_status, notes, created_at) values
  -- g37 (R4-B1, mirror): exact return on 15 Dec, a new leave applied at 08:30 on 22 Dec (before the import return), later flagged -> still two cycles
  (pg_temp.m(72), pg_temp.g(37), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-15', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-15 02:00+00', 'on_sick_leave', 'exact return, first leave', '2026-12-15 01:00+00'),
  (pg_temp.m(73), pg_temp.g(37), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-22', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 00:30+00', 'on_duty',       'second leave, acknowledged before the import return', '2026-12-22 00:00+00'),
  -- g38 (R4-B1, forward): a leave applied at 08:30 on 22 Dec (the leave the import return closes), later flagged, exact return on 28 Dec -> one cycle
  (pg_temp.m(74), pg_temp.g(38), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-22', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 00:30+00', 'on_duty',       'leave acknowledged before the import return', '2026-12-22 00:00+00'),
  (pg_temp.m(75), pg_temp.g(38), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-28', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-28 02:00+00', 'on_sick_leave', 'exact return of the same leave', '2026-12-28 01:00+00'),
  -- g39 (R4-F1): the leave is applied at 14:00 on 22 Dec, AFTER the import return, but dated 21 Dec; its exact return comes on 28 Dec -> two cycles
  (pg_temp.m(76), pg_temp.g(39), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-21', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 06:00+00', 'on_duty',       'back-dated leave, applied after the import return', '2026-12-22 05:30+00'),
  (pg_temp.m(77), pg_temp.g(39), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-28', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-28 02:00+00', 'on_sick_leave', 'exact return of the back-dated leave', '2026-12-28 01:00+00'),
  -- g40 (unknown moment, back-dated): the same shape with NO audit row -> date-only: dated before the audit's day it is not after the return, one cycle
  (pg_temp.m(78), pg_temp.g(40), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-21', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 06:00+00', 'on_duty',       'back-dated leave with no status-audit row', '2026-12-22 00:00+00'),
  (pg_temp.m(79), pg_temp.g(40), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-28', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-28 02:00+00', 'on_sick_leave', 'exact return of the same leave', '2026-12-28 01:00+00'),
  -- g41 (linking): the movement's only entry is its filing as pending; the entry that applied it is missing: no application entry -> date-only
  (pg_temp.m(80), pg_temp.g(41), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-22', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 06:00+00', 'on_duty',       'leave whose own flip has no audit row', '2026-12-22 00:00+00'),
  (pg_temp.m(81), pg_temp.g(41), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-28', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-28 02:00+00', 'on_sick_leave', 'exact return of the same leave', '2026-12-28 01:00+00'),
  -- g42 (linking): another sick leave of the same guard (m86, cancelled) was applied at 14:00 Manila, AFTER the import return; that entry is m86's, not this
  -- movement's (m82, no entry) -> date-only. A guard-wide match would take it and read m82 as applied after the return
  (pg_temp.m(82), pg_temp.g(42), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-22', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 07:00+00', 'on_duty',       'leave with no entry of its own, next to a cancelled leave that has one', '2026-12-22 05:30+00'),
  (pg_temp.m(86), pg_temp.g(42), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-21', 'cancelled',    'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 06:00+00', 'on_duty',       'cancelled leave, applied after the import return', '2026-12-21 05:30+00'),
  (pg_temp.m(83), pg_temp.g(42), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-28', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-28 02:00+00', 'on_sick_leave', 'exact return of the same leave', '2026-12-28 01:00+00'),
  -- g43 (employees_status_audit is not read): the leave is applied at 08:30 and closed by the import return; the guard then flips into sick leave AGAIN at
  -- 14:00 with no movement behind it (a direct edit). That later flip is no movement's moment: the leave stays before the return, one cycle
  (pg_temp.m(84), pg_temp.g(43), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-22', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 00:30+00', 'on_duty',       'leave applied before the import return', '2026-12-22 00:00+00'),
  (pg_temp.m(85), pg_temp.g(43), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-28', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-28 02:00+00', 'on_sick_leave', 'exact return of the same leave', '2026-12-28 01:00+00');
insert into public.employees_status_audit (employee_id, old_status, new_status, changed_by, changed_at) values
  (pg_temp.g(37), 'on_sick_leave', 'on_duty', null, '2026-12-22 01:28+00'),
  (pg_temp.g(38), 'on_sick_leave', 'on_duty', null, '2026-12-22 01:29+00'),
  (pg_temp.g(39), 'on_sick_leave', 'on_duty', null, '2026-12-22 01:30+00'),
  (pg_temp.g(40), 'on_sick_leave', 'on_duty', null, '2026-12-22 01:31+00'),
  (pg_temp.g(41), 'on_sick_leave', 'on_duty', null, '2026-12-22 01:32+00'),
  (pg_temp.g(42), 'on_sick_leave', 'on_duty', null, '2026-12-22 01:33+00'),
  (pg_temp.g(43), 'on_sick_leave', 'on_duty', null, '2026-12-22 01:34+00'),
  -- g43: the leave's own flip (08:30) and a later, unrelated flip into sick leave (14:00): neither is read
  (pg_temp.g(43), 'on_duty',   'on_sick_leave', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 00:30+00'),
  (pg_temp.g(43), 'on_duty',   'on_sick_leave', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 06:00+00');
-- the entries that applied the leaves of g37 - g39 (08:30, 08:30, 14:00 Manila) and g43 (08:30)
select pg_temp.ga(pg_temp.m(73), 'update', 'pending', 'acknowledged', '2026-12-22 00:30+00');
select pg_temp.ga(pg_temp.m(74), 'update', 'pending', 'acknowledged', '2026-12-22 00:30+00');
select pg_temp.ga(pg_temp.m(76), 'update', 'pending', 'acknowledged', '2026-12-22 06:00+00');
select pg_temp.ga(pg_temp.m(84), 'update', 'pending', 'acknowledged', '2026-12-22 00:30+00');
-- g41: the movement was filed pending and that is its only entry; g42: m86 (another leave of the guard) was applied at 14:00 and cancelled at 15:00
select pg_temp.ga(pg_temp.m(80), 'insert', null, 'pending', '2026-12-22 05:30+00');
select pg_temp.ga(pg_temp.m(86), 'update', 'pending', 'acknowledged', '2026-12-22 06:00+00');
select pg_temp.ga(pg_temp.m(86), 'update', 'acknowledged', 'cancelled', '2026-12-22 07:00+00');
-- the review-only moves of g37 / g38: flagged at 14:00 Manila, which re-stamps reviewed_at but never touches employees.status. The entry is an acknowledged -> flagged
-- UPDATE: applied -> applied, not an application, so the moment stays 08:30
update public.guard_movement_reports set review_status = 'flagged', reviewed_at = '2026-12-22 06:00+00' where id in (pg_temp.m(73), pg_temp.m(74));
select pg_temp.ga(pg_temp.m(73), 'update', 'acknowledged', 'flagged', '2026-12-22 06:00+00');
select pg_temp.ga(pg_temp.m(74), 'update', 'acknowledged', 'flagged', '2026-12-22 06:00+00');
select is((select count(*)::int from public.guard_movement_reports where id in (pg_temp.m(73), pg_temp.m(74)) and review_status = 'flagged' and reviewed_at > '2026-12-22 01:30+00'), 2,
  'R4-B1 fixture: both leaves were acknowledged before the import return and flagged after it (reviewed_at re-stamped past the return)');
select is((select count(*)::int || ' ' || sum(units) || ' ' || min(stat_day) || ' ' || max(stat_day) from public.v_deployment_stat_events where guard_id = pg_temp.g(37) and event_source = 'import'),
  '1 10000 2026-12-22 2026-12-22', 'R4-B1: a leave acknowledged before the import return and flagged after it still separates the cycles: the earlier exact return (15 Dec) does not hide the import return');
select is((select count(*)::int from public.v_deployment_stat_events where guard_id = pg_temp.g(38) and event_source = 'import')
          || ' ' || (select count(*)::int from public.v_deployment_stat_events where movement_id = pg_temp.m(75)), '0 1',
  'R4-B1 forward: a re-stamp past the import return does not make the leave it closes a later one: the 28 Dec exact return still hides the import return (counted once)');
select is((select count(*)::int || ' ' || sum(units) || ' ' || min(stat_day) || ' ' || max(stat_day) from public.v_deployment_stat_events where guard_id = pg_temp.g(39) and event_source = 'import'),
  '1 10000 2026-12-22 2026-12-22', 'R4-F1: a leave dated 21 Dec but applied after the 22 Dec import return separates the cycles: the import return is counted');
select is((select count(*)::int || ' ' || sum(units) || ' ' || min(stat_day) from public.v_deployment_stat_events where movement_id = pg_temp.m(77)),
  '1 10000 2026-12-28', 'R4-F1: and the 28 Dec exact return of the back-dated leave is counted too');
select is((select count(*)::int from public.v_deployment_stat_events where guard_id = pg_temp.g(40) and event_source = 'import')
          || ' ' || (select count(*)::int from public.v_deployment_stat_events where movement_id = pg_temp.m(79)), '0 1',
  'R4 unknown moment: a back-dated leave with no audit entry is not shown to come after the return (date-only): the exact return still hides the import return');
select is((select count(*)::int from public.v_deployment_stat_events where guard_id = pg_temp.g(41) and event_source = 'import')
          || ' ' || (select count(*)::int from public.v_deployment_stat_events where movement_id = pg_temp.m(81)), '0 1',
  'R4 linking: a movement whose only entry is its filing as pending was never shown to be applied: no moment, date-only');
select is((select count(*)::int from public.v_deployment_stat_events where guard_id = pg_temp.g(42) and event_source = 'import')
          || ' ' || (select count(*)::int from public.v_deployment_stat_events where movement_id = pg_temp.m(83)), '0 1',
  'R4 linking: the entry that applied ANOTHER leave of the same guard (cancelled since) is not this movement''s: no moment, date-only');
select is((select count(*)::int from public.v_deployment_stat_events where guard_id = pg_temp.g(43) and event_source = 'import')
          || ' ' || (select count(*)::int from public.v_deployment_stat_events where movement_id = pg_temp.m(85)), '0 1',
  'R4 linking: a later unrelated flip into the same status (no movement behind it) is no movement''s moment: the leave''s own entry stands and the exact return still hides the import return');

-- ---- R4 recheck (Codex P2): the moment belongs to the MOVEMENT, not to the guard's status history ----
-- Same run (22 Dec, window 9 - 22 Dec, import span 01:00 - 02:00 UTC = 09:00 - 10:00 Manila). The R4 rule took the guard's EARLIEST employees_status_audit flip
-- onto the leave status at or after the movement was created, which is not specific to the movement:
--   g44 overlapping pending leaves: two sick leaves are filed on 20 Dec (effective 21 and 22 Dec). The first is acknowledged on the 21st, the import returns the
--       guard at 09:35 on the 22nd, the second is acknowledged at 14:00 and its exact return follows on the 28th. Both movements matched the 21st flip, so the
--       second read as applied before the import return and the 28th return wrongly hid the 22nd one. The guard's real flips are in the fixture on purpose:
--       the rule must not read them.
--   g45 undo and re-apply: a leave acknowledged at 08:30, undone at 11:00, acknowledged again at 14:00 (after the import return). The obsolete first application
--       kept winning; the moment is the latest application.
--   g46 / g47 a leave the IMPORT filed in the same run (no audit entry in the fixture): it was filed already applied, so its moment is its filing (created_at).
--   g48 control: both overlapping leaves applied before the import return are one cycle with the 28th return.
--   g49 an admin-filed leave: inserted already applied (an INSERT entry, no review entry) at 14:00, after the import return.
--   g50 a leave applied by FLAGGING it (pending -> flagged applies like acknowledge) at 14:00, after the import return.
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, reviewed_at, prior_status, notes, created_at) values
  (pg_temp.m(87), pg_temp.g(44), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-21', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-21 02:00+00', 'on_duty',       'first of two overlapping pending leaves',  '2026-12-20 03:00+00'),
  (pg_temp.m(88), pg_temp.g(44), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-22', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 06:00+00', 'on_duty',       'second of two overlapping pending leaves', '2026-12-20 03:00+00'),
  (pg_temp.m(89), pg_temp.g(44), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-28', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-28 02:00+00', 'on_sick_leave', 'exact return of the second leave',          '2026-12-28 01:00+00'),
  (pg_temp.m(91), pg_temp.g(45), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-22', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 06:00+00', 'on_duty',       'leave acknowledged, undone, acknowledged again', '2026-12-20 03:00+00'),
  (pg_temp.m(92), pg_temp.g(45), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-28', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-28 02:00+00', 'on_sick_leave', 'exact return of the leave',                 '2026-12-28 01:00+00'),
  (pg_temp.m(94), pg_temp.g(46), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-28', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-28 02:00+00', 'on_sick_leave', 'exact return of the import-filed leave',   '2026-12-28 01:00+00'),
  (pg_temp.m(96), pg_temp.g(47), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-28', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-28 02:00+00', 'on_sick_leave', 'exact return of the import-filed leave',   '2026-12-28 01:00+00'),
  (pg_temp.m(97), pg_temp.g(48), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-21', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-21 02:00+00', 'on_duty',       'first of two overlapping pending leaves',  '2026-12-20 03:00+00'),
  (pg_temp.m(98), pg_temp.g(48), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-22', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 00:30+00', 'on_duty',       'second of two overlapping pending leaves', '2026-12-20 03:00+00'),
  (pg_temp.m(51), pg_temp.g(48), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-28', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-28 02:00+00', 'on_sick_leave', 'exact return of the second leave',          '2026-12-28 01:00+00');
-- the import's own leaves: filed by the system actor inside the run's span (the recorder links them to run 920051). g46 after the guard's return (09:40 vs 09:37 Manila), g47 before it
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, reviewed_at, prior_status, notes, created_at) values
  (pg_temp.m(93), pg_temp.g(46), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave', '2026-12-22', 'acknowledged', '00000000-0000-0000-0000-0000000005a5', '2026-12-22 01:40+00', 'on_duty',
   'Auto-filed by roster reseed — leave filed after the guard''s return in the same run', '2026-12-22 01:40+00'),
  (pg_temp.m(95), pg_temp.g(47), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave', '2026-12-22', 'acknowledged', '00000000-0000-0000-0000-0000000005a5', '2026-12-22 01:30+00', 'on_duty',
   'Auto-filed by roster reseed — leave filed before the guard''s return in the same run', '2026-12-22 01:30+00');
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, reviewed_at, prior_status, notes, created_at) values
  (pg_temp.m(54), pg_temp.g(50), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-22', 'flagged',      'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 06:00+00', 'on_duty',       'leave applied by flagging it', '2026-12-20 03:00+00'),
  (pg_temp.m(55), pg_temp.g(50), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-28', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-28 02:00+00', 'on_sick_leave', 'exact return of the flagged leave', '2026-12-28 01:00+00'),
  (pg_temp.m(52), pg_temp.g(49), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-22', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 06:00+00', 'on_duty',       'admin-filed leave, applied when filed', '2026-12-22 06:00+00'),
  (pg_temp.m(53), pg_temp.g(49), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-28', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-28 02:00+00', 'on_sick_leave', 'exact return of the admin-filed leave', '2026-12-28 01:00+00');
insert into public.employees_status_audit (employee_id, old_status, new_status, changed_by, changed_at) values
  (pg_temp.g(49), 'on_sick_leave', 'on_duty', null, '2026-12-22 01:39+00'),
  (pg_temp.g(50), 'on_sick_leave', 'on_duty', null, '2026-12-22 01:41+00'),
  -- the guard's real flips (g44, g45): the rule does not read them
  (pg_temp.g(44), 'on_duty',       'on_sick_leave', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-21 02:00+00'),
  (pg_temp.g(44), 'on_sick_leave', 'on_duty',       null,                                   '2026-12-22 01:35+00'),
  (pg_temp.g(44), 'on_duty',       'on_sick_leave', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 06:00+00'),
  (pg_temp.g(45), 'on_duty',       'on_sick_leave', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 00:30+00'),
  (pg_temp.g(45), 'on_sick_leave', 'on_duty',       null,                                   '2026-12-22 01:36+00'),
  (pg_temp.g(45), 'on_duty',       'on_sick_leave', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 06:00+00'),
  (pg_temp.g(46), 'on_sick_leave', 'on_duty',       null,                                   '2026-12-22 01:37+00'),
  (pg_temp.g(47), 'on_sick_leave', 'on_duty',       null,                                   '2026-12-22 01:37+00'),
  (pg_temp.g(48), 'on_sick_leave', 'on_duty',       null,                                   '2026-12-22 01:38+00');
select pg_temp.ga(pg_temp.m(87), 'update', 'pending',      'acknowledged', '2026-12-21 02:00+00');
select pg_temp.ga(pg_temp.m(88), 'update', 'pending',      'acknowledged', '2026-12-22 06:00+00');
select pg_temp.ga(pg_temp.m(91), 'update', 'pending',      'acknowledged', '2026-12-22 00:30+00');
select pg_temp.ga(pg_temp.m(91), 'update', 'acknowledged', 'pending',      '2026-12-22 03:00+00');
select pg_temp.ga(pg_temp.m(91), 'update', 'pending',      'acknowledged', '2026-12-22 06:00+00');
select pg_temp.ga(pg_temp.m(52), 'insert', null,           'acknowledged', '2026-12-22 06:00+00');
select pg_temp.ga(pg_temp.m(54), 'update', 'pending',      'flagged',      '2026-12-22 06:00+00');
select pg_temp.ga(pg_temp.m(97), 'update', 'pending',      'acknowledged', '2026-12-21 02:00+00');
select pg_temp.ga(pg_temp.m(98), 'update', 'pending',      'acknowledged', '2026-12-22 00:30+00');
select is((select count(*)::int from public.roster_import_movements where movement_id in (pg_temp.m(93), pg_temp.m(95)) and run_id = 920051), 2,
  'R4 recheck fixture: both import-filed leaves are recorded against the 22 Dec run');
select is((select count(*)::int || ' ' || sum(units) || ' ' || min(stat_day) || ' ' || max(stat_day) from public.v_deployment_stat_events where guard_id = pg_temp.g(44) and event_source = 'import'),
  '1 10000 2026-12-22 2026-12-22', 'R4 recheck, overlapping pending leaves: the second was applied after the 22 Dec import return, whatever the guard''s earlier flip says: the import return is counted');
select is((select count(*)::int || ' ' || sum(units) || ' ' || min(stat_day) from public.v_deployment_stat_events where movement_id = pg_temp.m(89)),
  '1 10000 2026-12-28', 'R4 recheck, overlapping pending leaves: and the 28 Dec exact return of the second leave is counted too');
select is((select count(*)::int || ' ' || sum(units) || ' ' || min(stat_day) || ' ' || max(stat_day) from public.v_deployment_stat_events where guard_id = pg_temp.g(45) and event_source = 'import'),
  '1 10000 2026-12-22 2026-12-22', 'R4 recheck, undo and re-apply: the moment is the re-apply (14:00, after the import return), not the obsolete first acknowledge (08:30): the import return is counted');
select is((select count(*)::int || ' ' || sum(units) || ' ' || min(stat_day) || ' ' || max(stat_day) from public.v_deployment_stat_events where guard_id = pg_temp.g(46) and event_source = 'import' and movement_id is null),
  '14 10000 2026-12-09 2026-12-22', 'R4 recheck, import-filed leave: filed (09:40) after the guard''s return (09:37), its moment is its filing: the import return is counted');
select is((select count(*)::int from public.v_deployment_stat_events where guard_id = pg_temp.g(47) and event_source = 'import' and movement_id is null)
          || ' ' || (select count(*)::int from public.v_deployment_stat_events where movement_id = pg_temp.m(96)), '0 1',
  'R4 recheck, import-filed leave control: filed (09:30) before the guard''s return (09:37) it is the leave the return closes: the 28 Dec exact return still hides the import return');
select is((select count(*)::int || ' ' || sum(units) || ' ' || min(stat_day) || ' ' || max(stat_day) from public.v_deployment_stat_events where guard_id = pg_temp.g(49) and event_source = 'import'),
  '1 10000 2026-12-22 2026-12-22', 'R4 recheck, admin-filed leave: inserted already applied at 14:00 (an INSERT entry), after the import return: its moment is the insert, the import return is counted');
select is((select count(*)::int || ' ' || sum(units) || ' ' || min(stat_day) || ' ' || max(stat_day) from public.v_deployment_stat_events where guard_id = pg_temp.g(50) and event_source = 'import'),
  '1 10000 2026-12-22 2026-12-22', 'R4 recheck, flag applies: a leave applied by flagging it (pending -> flagged) at 14:00, after the import return, has that moment: the import return is counted');
select is((select count(*)::int from public.v_deployment_stat_events where guard_id = pg_temp.g(48) and event_source = 'import')
          || ' ' || (select count(*)::int from public.v_deployment_stat_events where movement_id = pg_temp.m(51)), '0 1',
  'R4 recheck, overlapping pending leaves control: both applied before the import return are the leave it closes: the 28 Dec exact return still hides it');

-- ---- R5-B1: the exact movement-in has a MOMENT too (its own guard_movement_audit entry), so a leave applied between the two returns separates them ----
-- Same run (22 Dec, window 9 - 22 Dec, import span 09:00 - 10:00 Manila). Until R5-B1 the exact return was a DATE: an out-movement dated its day was
-- "before" it, whatever its moment, so a leave applied BETWEEN an exact return and an import return of the same day (or the next) never separated the two.
-- Each guard has an exact return x (an assignment order, acknowledged at the moment of its entry), an import return q (the audit row at 09:4x Manila) and
-- a sick leave y; the assertion is the guard's import-return rows and the movement-in units (10000 = one return, 20000 = two) it counts.
--   g51 (the finding)  x 08:00, y 08:30 (dated the same day), q 09:42, all on 22 Dec -> y lies between x and q: two returns
--   g52 (mirror)       x 08:00 and y 10:00 on 21 Dec (y dated the same day), q 09:43 on 22 Dec -> two returns
--   g53 (control)      y applied BEFORE the morning return (07:00): the leave both returns close -> one return
--   g54 (control)      y applied AFTER both returns (14:00): a later leave neither return belongs to -> one return
--   g55 (control)      the same, with the exact return on the day before the import return (mirror) -> one return
--   g56 (unknown)      the exact return has its entry, the leave has none: the date-only rule decides (reviewed_at is ignored) -> one return
--   g57 (forward)      y applied 14:00 after q, the exact return of y only on 28 Dec (its own entry): y lies between q and x -> two returns
--   g58 (forward)      y applied 08:30 before q, the exact return on 28 Dec: the leave both returns close -> one return
--   g59 (back-dated)   x applied 08:00 on 21 Dec, a leave DATED 20 Dec but applied 10:00 on the 21st, q on the 22nd: applied after x, so two returns
create function pg_temp.mi(gd int) returns text language sql as $f$
  select (select count(*)::int || ' ' || coalesce(sum(units), 0) || ' ' || coalesce(min(stat_day)::text, '-') || ' ' || coalesce(max(stat_day)::text, '-')
            from public.v_deployment_stat_events where guard_id = pg_temp.g(gd) and event_source = 'import')
      || ' / ' || (select coalesce(sum(units), 0) from public.v_deployment_stat_events where guard_id = pg_temp.g(gd) and movement_type = 'assignment_order')
$f$;
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, reviewed_at, prior_status, notes, created_at) values
  (pg_temp.m(56), pg_temp.g(51), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-22', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 00:00+00', 'on_sick_leave', 'R5-B1 g51: exact return, 08:00',            '2026-12-21 16:00+00'),
  (pg_temp.m(57), pg_temp.g(51), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-22', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 00:30+00', 'on_duty',       'R5-B1 g51: new leave, 08:30',              '2026-12-21 16:00+00'),
  (pg_temp.m(58), pg_temp.g(52), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-21', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-21 00:00+00', 'on_sick_leave', 'R5-B1 g52: exact return, 08:00 on the 21st', '2026-12-20 16:00+00'),
  (pg_temp.m(59), pg_temp.g(52), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-21', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-21 02:00+00', 'on_duty',       'R5-B1 g52: new leave, 10:00 on the 21st',  '2026-12-20 16:00+00'),
  (pg_temp.m(22), pg_temp.g(53), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-22', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-21 23:00+00', 'on_duty',       'R5-B1 g53: leave, 07:00',                  '2026-12-21 16:00+00'),
  (pg_temp.m(23), pg_temp.g(53), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-22', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 00:00+00', 'on_sick_leave', 'R5-B1 g53: exact return, 08:00',            '2026-12-21 16:00+00'),
  (pg_temp.m(24), pg_temp.g(54), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-22', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 00:00+00', 'on_sick_leave', 'R5-B1 g54: exact return, 08:00',            '2026-12-21 16:00+00'),
  (pg_temp.m(25), pg_temp.g(54), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-22', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 06:00+00', 'on_duty',       'R5-B1 g54: leave after both returns, 14:00', '2026-12-21 16:00+00'),
  (pg_temp.m(26), pg_temp.g(55), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-21', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-21 00:00+00', 'on_sick_leave', 'R5-B1 g55: exact return, 08:00 on the 21st', '2026-12-20 16:00+00'),
  (pg_temp.m(27), pg_temp.g(55), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-22', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 06:00+00', 'on_duty',       'R5-B1 g55: leave after the import return, 14:00', '2026-12-21 16:00+00'),
  (pg_temp.m(28), pg_temp.g(56), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-22', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 00:00+00', 'on_sick_leave', 'R5-B1 g56: exact return, 08:00',            '2026-12-21 16:00+00'),
  (pg_temp.m(29), pg_temp.g(56), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-22', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 00:30+00', 'on_duty',       'R5-B1 g56: leave with no audit entry',     '2026-12-21 16:00+00'),
  (pg_temp.m(30), pg_temp.g(57), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-22', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 06:00+00', 'on_duty',       'R5-B1 g57: leave applied after the import return, 14:00', '2026-12-21 16:00+00'),
  (pg_temp.m(33), pg_temp.g(57), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-28', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-28 02:00+00', 'on_sick_leave', 'R5-B1 g57: exact return of that leave, 28 Dec', '2026-12-28 01:00+00'),
  (pg_temp.m(45), pg_temp.g(58), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-22', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-22 00:30+00', 'on_duty',       'R5-B1 g58: leave applied before the import return, 08:30', '2026-12-21 16:00+00'),
  (pg_temp.m(46), pg_temp.g(58), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-28', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-28 02:00+00', 'on_sick_leave', 'R5-B1 g58: exact return of that leave, 28 Dec', '2026-12-28 01:00+00'),
  (pg_temp.m(47), pg_temp.g(59), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'assignment_order', '2026-12-21', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-21 00:00+00', 'on_sick_leave', 'R5-B1 g59: exact return, 08:00 on the 21st', '2026-12-20 16:00+00'),
  (pg_temp.m(48), pg_temp.g(59), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave',    '2026-12-20', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', '2026-12-21 02:00+00', 'on_duty',       'R5-B1 g59: leave dated the 20th, applied 10:00 on the 21st', '2026-12-20 16:00+00');
insert into public.employees_status_audit (employee_id, old_status, new_status, changed_by, changed_at) values
  (pg_temp.g(51), 'on_sick_leave', 'on_duty', null, '2026-12-22 01:42+00'),
  (pg_temp.g(52), 'on_sick_leave', 'on_duty', null, '2026-12-22 01:43+00'),
  (pg_temp.g(53), 'on_sick_leave', 'on_duty', null, '2026-12-22 01:44+00'),
  (pg_temp.g(54), 'on_sick_leave', 'on_duty', null, '2026-12-22 01:45+00'),
  (pg_temp.g(55), 'on_sick_leave', 'on_duty', null, '2026-12-22 01:46+00'),
  (pg_temp.g(56), 'on_sick_leave', 'on_duty', null, '2026-12-22 01:47+00'),
  (pg_temp.g(57), 'on_sick_leave', 'on_duty', null, '2026-12-22 01:48+00'),
  (pg_temp.g(58), 'on_sick_leave', 'on_duty', null, '2026-12-22 01:49+00'),
  (pg_temp.g(59), 'on_sick_leave', 'on_duty', null, '2026-12-22 01:50+00');
-- the entries that applied each movement (an admin's review: pending -> acknowledged); m29 (g56) is the one leave with no entry
select pg_temp.ga(pg_temp.m(56), 'update', 'pending', 'acknowledged', '2026-12-22 00:00+00');
select pg_temp.ga(pg_temp.m(57), 'update', 'pending', 'acknowledged', '2026-12-22 00:30+00');
select pg_temp.ga(pg_temp.m(58), 'update', 'pending', 'acknowledged', '2026-12-21 00:00+00');
select pg_temp.ga(pg_temp.m(59), 'update', 'pending', 'acknowledged', '2026-12-21 02:00+00');
select pg_temp.ga(pg_temp.m(22), 'update', 'pending', 'acknowledged', '2026-12-21 23:00+00');
select pg_temp.ga(pg_temp.m(23), 'update', 'pending', 'acknowledged', '2026-12-22 00:00+00');
select pg_temp.ga(pg_temp.m(24), 'update', 'pending', 'acknowledged', '2026-12-22 00:00+00');
select pg_temp.ga(pg_temp.m(25), 'update', 'pending', 'acknowledged', '2026-12-22 06:00+00');
select pg_temp.ga(pg_temp.m(26), 'update', 'pending', 'acknowledged', '2026-12-21 00:00+00');
select pg_temp.ga(pg_temp.m(27), 'update', 'pending', 'acknowledged', '2026-12-22 06:00+00');
select pg_temp.ga(pg_temp.m(28), 'update', 'pending', 'acknowledged', '2026-12-22 00:00+00');
select pg_temp.ga(pg_temp.m(30), 'update', 'pending', 'acknowledged', '2026-12-22 06:00+00');
select pg_temp.ga(pg_temp.m(33), 'update', 'pending', 'acknowledged', '2026-12-28 02:00+00');
select pg_temp.ga(pg_temp.m(45), 'update', 'pending', 'acknowledged', '2026-12-22 00:30+00');
select pg_temp.ga(pg_temp.m(46), 'update', 'pending', 'acknowledged', '2026-12-28 02:00+00');
select pg_temp.ga(pg_temp.m(47), 'update', 'pending', 'acknowledged', '2026-12-21 00:00+00');
select pg_temp.ga(pg_temp.m(48), 'update', 'pending', 'acknowledged', '2026-12-21 02:00+00');
select is(pg_temp.mi(51), '1 10000 2026-12-22 2026-12-22 / 20000',
  'R5-B1: an exact return (08:00), a leave applied after it (08:30) and the import return (09:42) the same day are two returns: movement_in counts both');
select is(pg_temp.mi(52), '1 10000 2026-12-22 2026-12-22 / 20000',
  'R5-B1 mirror: an exact return (08:00 on the 21st), a leave dated the same day applied after it (10:00) and the import return of the 22nd are two returns');
select is(pg_temp.mi(53), '0 0 - - / 10000',
  'R5-B1 control: a leave applied BEFORE the morning exact return is the leave both returns close: the exact return still hides the import return (counted once)');
select is(pg_temp.mi(54), '0 0 - - / 10000',
  'R5-B1 control: a leave applied AFTER both returns is no boundary between them: the exact return still hides the import return (counted once)');
select is(pg_temp.mi(55), '0 0 - - / 10000',
  'R5-B1 mirror control: an exact return on the 21st and a leave applied after the 22nd import return: the exact return still hides the import return (counted once)');
select is(pg_temp.mi(56), '0 0 - - / 10000',
  'R5-B1 unknown moment: a leave with no audit entry next to an exact return that has one falls back to the date-only rule (reviewed_at is ignored): counted once');
select is(pg_temp.mi(57), '1 10000 2026-12-22 2026-12-22 / 20000',
  'R5-B1 forward: a leave applied after the import return and the exact return of it on 28 Dec (both moments known) are two cycles: movement_in counts both');
select is(pg_temp.mi(58), '0 0 - - / 10000',
  'R5-B1 forward control: a leave applied before the import return and its exact return on 28 Dec (both moments known) are one cycle: counted once');
select is(pg_temp.mi(59), '2 10000 2026-12-21 2026-12-22 / 20000',
  'R5-B1 back-dated: a leave dated before the exact return but applied after it (10:00 vs 08:00) separates the two returns: the import return is counted (from the day after that leave)');

-- ---- R2-F3: a run the tooling never finished is not a window boundary ----
-- A run killed outright (SIGKILL, power loss) never reaches finish_roster_import_run(run_id, false), so it must not count as a
-- success: not while it is still open, and not after the next begin_roster_import_run() closes it as stale. Isolated from the fixtures
-- above (a fresh sweep: no other run, import movement or audit row), on a timeline in September 2026, after the zero floor and long
-- before any real clock, so begin's 6-hour stale rule applies to it whatever the date is:
--   Z  1 Sep  finished ok          control: a later begin must leave a finished run alone
--   X  5 Sep  begun, then killed   never finished; its first chunk filed movement mX; started_at moved back past 6 h of the real clock
--   Y  9 Sep  finished ok          the retry: it adopts X's work, its window reaches back over the whole gap since Z
--   B  today  begun, never finished the run the begin call below opens: an unfinished run is not a boundary either
delete from public.employees_status_audit;
delete from public.guard_movement_audit;
delete from public.roster_import_movements;
delete from public.roster_import_runs;
delete from public.guard_movement_reports where submitted_by in ('00000000-0000-0000-0000-0000000005a5', 'a7a7a7a7-0000-4000-8000-0000000000a1');
insert into public.roster_import_runs (run_id, run_day, started_at, finished_at) overriding system value values
  (930001, '2026-09-01', '2026-09-01 01:00+00', '2026-09-01 02:00+00'),
  (930003, '2026-09-09', '2026-09-09 01:00+00', '2026-09-09 02:00+00');
insert into t_ris select 'f3_x', public.begin_roster_import_run()::text;
select is((select (finished_at is null)::text || ' ' || ok::text from public.roster_import_runs where run_id = (select v::bigint from t_ris where k = 'f3_x')), 'true true',
  'R2-F3 fixture: a begun run that nobody finishes is open, with ok still at its default');
update public.roster_import_runs set run_day = '2026-09-05', started_at = '2026-09-05 01:00+00' where run_id = (select v::bigint from t_ris where k = 'f3_x');
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, expected_return, review_status, submitted_by, reviewed_at, prior_status, notes, created_at) values
  (pg_temp.m(50), pg_temp.g(30), 'a7a7a7a7-0000-4000-8000-0000000000b1', 'on_sick_leave', '2026-09-05', null, 'acknowledged', '00000000-0000-0000-0000-0000000005a5', '2026-09-05 01:30+00', 'on_duty',
   'Auto-filed by roster reseed — first chunk of the run that was killed', '2026-09-05 01:30+00');
select is((select (run_id = (select v::bigint from t_ris where k = 'f3_x'))::text || ' ' || run_day from public.roster_import_movements where movement_id = pg_temp.m(50)), 'true 2026-09-05',
  'R2-F3 fixture: the killed run''s movement is linked to it');

-- the killed run is still open and no later begin has run: it is not a boundary yet
select is((select string_agg(run_day::text, ',' order by run_day) from (select distinct run_day from public._deployment_stat_import_windows()) x), '2026-09-01,2026-09-09',
  'R2-F3: an open run with no later begin is not a run day (outcome unknown: not a boundary until it finishes)');
select is((select count(*)::int || ' ' || sum(units) || ' ' || min(stat_day) || ' ' || max(stat_day) || ' ' || bool_and(estimated)::text from public.v_deployment_stat_events where movement_id = pg_temp.m(50)),
  '8 10000 2026-09-02 2026-09-09 true', 'R2-F3: and its movement is spread by the next successful run over the whole gap since the last one, not over its own days');

-- the next import begins: the stale open run is closed, as failed
insert into t_ris select 'f3_b', public.begin_roster_import_run()::text;
select is((select (finished_at = '2026-09-05 01:30+00')::text || ' ' || ok::text from public.roster_import_runs where run_id = (select v::bigint from t_ris where k = 'f3_x')), 'true false',
  'R2-F3: begin closes the stale open run at its last linked movement AND marks it failed');
select is((select count(*)::int from public.roster_import_runs where run_id in (930001, 930003) and ok and finished_at in ('2026-09-01 02:00+00', '2026-09-09 02:00+00')), 2,
  'R2-F3 control: runs that were finished ok are untouched by a later begin (ok stays true, finished_at unchanged)');
select is((select string_agg(run_day::text, ',' order by run_day) from (select distinct run_day from public._deployment_stat_import_windows() where run_day < '2026-10-01') x), '2026-09-01,2026-09-09',
  'R2-F3: the run closed as stale is not a run day (the row is kept for audit)');
select is((select window_start::text from public._deployment_stat_import_windows() where run_day = '2026-09-09' limit 1), '2026-09-02',
  'R2-F3: the retry''s window starts the day after the last SUCCESSFUL run');
select is((select count(*)::int || ' ' || sum(units) || ' ' || min(stat_day) || ' ' || max(stat_day) || ' ' || bool_and(estimated)::text || ' ' || max(import_run_day) from public.v_deployment_stat_events where movement_id = pg_temp.m(50)),
  '8 10000 2026-09-02 2026-09-09 true 2026-09-09', 'R2-F3: the closed-as-failed run''s movement belongs to the retry''s window (8 days from 2 Sep), not to its own day (5 Sep)');

-- B is open (begun, never finished): not a boundary, so a day after the retry stays awaiting until B finishes
select is((select count(*)::int from public._deployment_stat_import_windows() w
            where w.run_day = (select r.run_day from public.roster_import_runs r where r.run_id = (select v::bigint from t_ris where k = 'f3_b'))), 0,
  'R2-F3: a run that is begun and not finished yet is not a run day');
select lives_ok($$ select public.compute_deployment_stats('2026-09-12') $$, 'compute runs for a day after the retry while the newest run is still open');
select is((select awaiting::text || ' ' || coalesce(run_day::text, 'null') from public.deployment_stat_import_state where day = '2026-09-12'), 'true null',
  'R2-F3: that day stays awaiting: the unfinished run covers nothing yet');
select lives_ok($$ select public.finish_roster_import_run((select v::bigint from t_ris where k = 'f3_b')) $$, 'the newest run finishes ok');
select lives_ok($$ select public.compute_deployment_stats('2026-09-12') $$, 'compute runs again for the day');
select is((select awaiting::text || ' ' || (run_day = (select r.run_day from public.roster_import_runs r where r.run_id = (select v::bigint from t_ris where k = 'f3_b')))::text || ' ' || window_start
             from public.deployment_stat_import_state where day = '2026-09-12'), 'false true 2026-09-10',
  'R2-F3: once it finished ok it is a boundary: the day is covered by it, its window starting the day after the retry');

-- ---- grants, security_invoker, policy, compute's definition ----
select ok((select reloptions @> array['security_invoker=true'] from pg_class where oid = 'public.v_deployment_stat_events'::regclass), 'v_deployment_stat_events keeps security_invoker');
select is((select string_agg(attname, ',' order by attnum) from pg_attribute where attrelid = 'public.v_deployment_stat_events'::regclass and attnum > 0),
  'event_source,movement_id,guard_id,movement_type,stat_day,prior_status,target_status,desirable,may_reapply,effective_date,expected_return,units,estimated,import_run_day',
  'the view keeps its 11 live columns in order and appends units, estimated, import_run_day');
select ok(not has_table_privilege('anon', 'public.v_deployment_stat_events', 'SELECT') and not has_table_privilege('authenticated', 'public.v_deployment_stat_events', 'SELECT')
          and has_table_privilege('service_role', 'public.v_deployment_stat_events', 'SELECT'), 'only service_role can select the events view');
select ok((select bool_and(not has_function_privilege('anon', p.oid, 'EXECUTE') and not has_function_privilege('authenticated', p.oid, 'EXECUTE') and has_function_privilege('service_role', p.oid, 'EXECUTE'))
             from pg_proc p where p.oid in ('public._deployment_stat_zero_floor()'::regprocedure, 'public._deployment_stat_import_windows()'::regprocedure,
                                            'public._deployment_stat_event_rows(date,date)'::regprocedure, 'public.deployment_stat_events_for_day(date)'::regprocedure)),
  'only service_role can execute the floor, windows, expansion and day helper');
select ok((select bool_and(not p.prosecdef and exists (select 1 from unnest(p.proconfig) c where c like 'search_path=%'))
             from pg_proc p where p.oid in ('public._deployment_stat_import_windows()'::regprocedure, 'public._deployment_stat_event_rows(date,date)'::regprocedure, 'public.deployment_stat_events_for_day(date)'::regprocedure)),
  'the expansion, windows and day helper are SECURITY INVOKER with a pinned search_path');
select is((select proacl::text || ' ' || coalesce(proconfig::text, '') || ' ' || prosecdef::text from pg_proc where oid = 'public.compute_deployment_stats(date)'::regprocedure),
  '{postgres=X/postgres,service_role=X/postgres} {search_path=public,lock_timeout=5s} true', 'compute_deployment_stats keeps SECURITY DEFINER, its ACL and its proconfig (search_path plus the 5 s lock_timeout of 20261111100100)');
select is((select p.prosrc like '%c_zero_floor%' and p.prosrc like '%deployment_stat_events_for_day%' and p.prosrc like '%deployment_stat_import_state%' from pg_proc p where p.oid = 'public.compute_deployment_stats(date)'::regprocedure), true,
  'compute_deployment_stats carries the floor, the day helper and the import state');
select is((select count(*)::int from pg_policies a join pg_policies b on b.schemaname = 'public' and b.tablename = 'deployment_stat_daily' and b.policyname = 'deployment_stat_daily_read'
             where a.schemaname = 'public' and a.tablename = 'deployment_stat_import_state' and a.policyname = 'deployment_stat_import_state_read'
               and a.cmd = b.cmd and a.roles = b.roles and a.qual = b.qual), 1, 'deployment_stat_import_state_read mirrors deployment_stat_daily_read exactly');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a7a7a7a7-0000-4000-8000-0000000000d1","role":"authenticated"}', true);
select throws_ok($$ select count(*) from public.v_deployment_stat_events $$, '42501', null, 'a signed-in session cannot read the events view');
select throws_ok($$ select * from public.deployment_stat_events_for_day('2026-10-12') $$, '42501', null, 'a signed-in session cannot call the day helper');
select throws_ok($$ select * from public._deployment_stat_event_rows(null, null) $$, '42501', null, 'a signed-in session cannot call the expansion');
select throws_ok($$ select public.compute_deployment_stats('2026-10-12') $$, '42501', null, 'a signed-in session cannot call compute_deployment_stats');
reset role;
set local role anon;
select throws_ok($$ select * from public.deployment_stat_events_for_day('2026-10-12') $$, '42501', null, 'anon cannot call the day helper');
reset role;
set local role service_role;
select lives_ok($$ select count(*) from public.v_deployment_stat_events $$, 'service_role can read the events view');
select lives_ok($$ select count(*) from public.deployment_stat_events_for_day('2026-10-12') $$, 'service_role can call the day helper');
select lives_ok($$ select public.compute_deployment_stats('2026-10-12') $$, 'service_role can call compute_deployment_stats');
reset role;


select * from finish();
rollback;
