-- Proof for #2063 (migration 20261201120000_cron_run_results_history.sql): public.cron_run_result_history keeps ONE ROW PER RUN, so a manual call of
-- public.cron_return_due_borrowed() never replaces the scheduled run's result (which Cron Health reads for a partial failure). public.cron_run_results is
-- NOT changed: it stays the latest-call row, keyed by job_name. Run by `supabase test db`.
--   A. the keys: cron_run_results still (job_name); cron_run_result_history (job_name, run_started_at), RLS on, no policy
--   B. the #2063 scenario: an older "scheduled" history row with errors 3 survives a manual call (both history rows present, the old one unchanged);
--      cron_run_results still holds ONE row, the latest call's
--   C. two calls in ONE transaction share now() and leave one history row (the upsert of a run is still an upsert) and one cron_run_results row
--   D. retention: this job's history rows older than 35 days are deleted by the call, 34 days are kept, another job's rows are never touched
--   E. the two sub-blocks are independent: a history table that cannot be written (dropped) does not lose the cron_run_results row
--   F. access under real roles on BOTH tables: service_role allowed (SELECT / INSERT / UPDATE / DELETE, EXECUTE); anon and authenticated denied on every
--      verb and on EXECUTE (RLS on, no policy; the function is service_role only)
-- Synthetic fixtures only; everything rolls back. Keep plan(n) in step.
begin;
create extension if not exists pgtap with schema extensions;
select plan(49);

-- a result table the roles below may write to (their statements run inside pg_temp.try, which answers 'ok' or 'SQLSTATE|message')
create temp table t_res (k text primary key, v text);
grant all on t_res to public;
create function pg_temp.try(p_sql text) returns text language plpgsql as $f$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate || '|' || sqlerrm;
end $f$;
grant execute on function pg_temp.try(text) to public;

-- a clean slate for the two jobs of this test (a fresh test database holds no row)
delete from public.cron_run_results where job_name in ('borrowed-auto-return', 'zz-pgtap-other-job');
delete from public.cron_run_result_history where job_name in ('borrowed-auto-return', 'zz-pgtap-other-job');

-- ============================================================================================================
-- A. the keys
-- ============================================================================================================
select is((select array_agg(a.attname::text order by k.ord)
             from pg_constraint c cross join lateral unnest(c.conkey) with ordinality k(attnum, ord) join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum
            where c.conrelid = 'public.cron_run_results'::regclass and c.conname = 'cron_run_results_pkey' and c.contype = 'p'),
          array['job_name'], 'A1 cron_run_results is still keyed by (job_name)');
select is((select count(*)::int from pg_constraint where conrelid = 'public.cron_run_results'::regclass and contype in ('p', 'u')), 1, 'A2 cron_run_results has no other key');
select is((select array_agg(a.attname::text order by k.ord)
             from pg_constraint c cross join lateral unnest(c.conkey) with ordinality k(attnum, ord) join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum
            where c.conrelid = 'public.cron_run_result_history'::regclass and c.contype = 'p'),
          array['job_name', 'run_started_at'], 'A3 the history primary key is (job_name, run_started_at)');
select is((select count(*)::int from pg_constraint where conrelid = 'public.cron_run_result_history'::regclass and contype in ('p', 'u')), 1, 'A4 the history has no other key');
select is((select (select relrowsecurity from pg_class where oid = 'public.cron_run_result_history'::regclass)::text
                  || (select count(*) from pg_policy where polrelid = 'public.cron_run_result_history'::regclass)::text), 'true0', 'A5 the history has RLS on and no policy');

-- ============================================================================================================
-- B. a manual call does not replace the scheduled run's row (#2063)
-- ============================================================================================================
insert into public.cron_run_result_history (job_name, run_started_at, run_finished_at, returned, skipped, errors, first_sqlstate)
values ('borrowed-auto-return', now() - interval '10 hours', now() - interval '10 hours' + interval '3 seconds', 7, 1, 3, '55P03');
insert into public.cron_run_results (job_name, run_started_at, run_finished_at, returned, skipped, errors, first_sqlstate)
values ('borrowed-auto-return', now() - interval '10 hours', now() - interval '10 hours' + interval '3 seconds', 7, 1, 3, '55P03');
select is(public.cron_return_due_borrowed(), 0, 'B1 the manual call runs (no loan is due in this fixture)');
select is((select count(*)::int from public.cron_run_result_history where job_name = 'borrowed-auto-return'), 2, 'B2 the manual call added its own history row: both rows are present');
select is((select returned || '|' || skipped || '|' || errors || '|' || first_sqlstate || '|' || (run_started_at = now() - interval '10 hours')::text
             from public.cron_run_result_history where job_name = 'borrowed-auto-return' and run_started_at < now()),
          '7|1|3|55P03|true', 'B3 the older scheduled history row is unchanged (errors 3, first SQLSTATE 55P03, same start)');
select is((select returned || '|' || skipped || '|' || errors || '|' || coalesce(first_sqlstate, '-') || '|' || (run_finished_at >= run_started_at)::text
             from public.cron_run_result_history where job_name = 'borrowed-auto-return' and run_started_at = now()),
          '0|0|0|-|true', 'B4 the manual call wrote its own history row under run_started_at = the transaction start');
select is((select count(*)::int from public.cron_run_results where job_name = 'borrowed-auto-return'), 1, 'B5 cron_run_results still holds ONE row for the job');
select is((select returned || '|' || skipped || '|' || errors || '|' || coalesce(first_sqlstate, '-') || '|' || (run_started_at = now())::text
             from public.cron_run_results where job_name = 'borrowed-auto-return'),
          '0|0|0|-|true', 'B6 that row is the latest call (the legacy shape: the manual call replaced it, the history kept the scheduled run)');

-- ============================================================================================================
-- C. two calls in one transaction share now(): one row
-- ============================================================================================================
select is(public.cron_return_due_borrowed(), 0, 'C1 a second call in the same transaction');
select is((select count(*)::int from public.cron_run_result_history where job_name = 'borrowed-auto-return' and run_started_at = now()), 1, 'C2 two calls in one transaction leave ONE history row for that run');
select is((select count(*)::int from public.cron_run_result_history where job_name = 'borrowed-auto-return'), 2, 'C3 the older history row is still the only other row');
select is((select count(*)::int from public.cron_run_results where job_name = 'borrowed-auto-return'), 1, 'C4 cron_run_results still holds one row');

-- ============================================================================================================
-- D. retention: 35 days, this job only, history only
-- ============================================================================================================
insert into public.cron_run_result_history (job_name, run_started_at, run_finished_at, returned, skipped, errors) values
  ('borrowed-auto-return', now() - interval '36 days', now() - interval '36 days', 1, 0, 0),
  ('borrowed-auto-return', now() - interval '34 days', now() - interval '34 days', 2, 0, 0),
  ('zz-pgtap-other-job',   now() - interval '40 days', now() - interval '40 days', 3, 0, 0),
  ('zz-pgtap-other-job',   now() - interval '1 day',   now() - interval '1 day',   4, 0, 0);
select is(public.cron_return_due_borrowed(), 0, 'D1 a call after the old rows exist');
select is((select count(*)::int from public.cron_run_result_history where job_name = 'borrowed-auto-return' and run_started_at = now() - interval '36 days'), 0, 'D2 the 36-day-old row of this job is deleted');
select is((select count(*)::int from public.cron_run_result_history where job_name = 'borrowed-auto-return' and run_started_at = now() - interval '34 days'), 1, 'D3 the 34-day-old row of this job is kept');
select is((select count(*)::int from public.cron_run_result_history where job_name = 'borrowed-auto-return' and run_started_at = now() - interval '10 hours'), 1, 'D4 the 10-hour-old scheduled row is kept');
select is((select string_agg(returned::text, ',' order by returned) from public.cron_run_result_history where job_name = 'zz-pgtap-other-job'), '3,4', 'D5 another job''s rows are never touched (even the 40-day-old one)');
select is((select count(*)::int from public.cron_run_result_history where job_name = 'borrowed-auto-return'), 3, 'D6 this job keeps exactly the 34-day, the 10-hour and the current row');

-- ============================================================================================================
-- E. the sub-blocks are independent: a history that cannot be written does not lose the cron_run_results row
-- ============================================================================================================
savepoint before_drop;
delete from public.cron_run_results where job_name = 'borrowed-auto-return';
drop table public.cron_run_result_history;
select is(public.cron_return_due_borrowed(), 0, 'E1 the job still runs without its history table (the failure is a WARNING, never an error)');
select is((select count(*)::int from public.cron_run_results where job_name = 'borrowed-auto-return' and run_started_at = now()), 1, 'E2 its cron_run_results row was still written');
rollback to savepoint before_drop;
select is(to_regclass('public.cron_run_result_history') is not null, true, 'E3 (control) the history table is back after the savepoint rollback');

-- ============================================================================================================
-- G. the transition: a failing result that lives only in cron_run_results (written by the previous body) is kept by the next call (R3-B1)
--    (the migration's own seed step runs once at apply time over the rows then present: it is proven in the sql-arms arm, not here, where the migration is already applied)
-- ============================================================================================================
delete from public.cron_run_result_history where job_name = 'borrowed-auto-return';
delete from public.cron_run_results where job_name = 'borrowed-auto-return';
-- what a call of the M1 body leaves: ONE cron_run_results row, no history row (a failing nightly run 7 hours ago)
insert into public.cron_run_results (job_name, run_started_at, run_finished_at, returned, skipped, errors, first_sqlstate)
values ('borrowed-auto-return', now() - interval '7 hours', now() - interval '7 hours' + interval '3 seconds', 4, 0, 2, '23514');
select is((select count(*)::int from public.cron_run_result_history where job_name = 'borrowed-auto-return'), 0, 'G1 (setup) the failing run lives only in cron_run_results');
select is(public.cron_return_due_borrowed(), 0, 'G2 a manual call of the new body runs over it');
select is((select errors || '|' || first_sqlstate || '|' || returned from public.cron_run_result_history
            where job_name = 'borrowed-auto-return' and run_started_at = now() - interval '7 hours'),
          '2|23514|4', 'G3 the failing run was copied into the history BEFORE the call overwrote cron_run_results');
select is((select count(*)::int from public.cron_run_results where job_name = 'borrowed-auto-return' and run_started_at = now() and errors = 0), 1, 'G4 cron_run_results now holds the manual call (the failing run is gone from it)');
-- the reader-equivalent query: history rows with errors in a window range around the failing run
select is((select count(*)::int from public.cron_run_result_history
            where job_name = 'borrowed-auto-return' and errors > 0 and run_started_at between now() - interval '8 hours' and now() - interval '6 hours'), 1, 'G5 the reader finds the failing run (errors > 0 in the window) after the manual call');

-- ============================================================================================================
-- F. access under real roles, both tables
-- ============================================================================================================
-- service_role: allowed on every verb and on EXECUTE
set local role service_role;
insert into t_res values ('sr_select', pg_temp.try($$ select count(*) from public.cron_run_results $$));
insert into t_res values ('sr_insert', pg_temp.try($$ insert into public.cron_run_results (job_name, run_started_at, run_finished_at, errors) values ('zz-pgtap-other-job', now(), now(), 0) $$));
insert into t_res values ('sr_update', pg_temp.try($$ update public.cron_run_results set errors = 0 where job_name = 'zz-pgtap-other-job' $$));
insert into t_res values ('sr_delete', pg_temp.try($$ delete from public.cron_run_results where job_name = 'zz-pgtap-other-job' $$));
insert into t_res values ('sr_exec', pg_temp.try($$ select public.cron_return_due_borrowed() $$));
insert into t_res values ('srh_select', pg_temp.try($$ select count(*) from public.cron_run_result_history $$));
insert into t_res values ('srh_insert', pg_temp.try($$ insert into public.cron_run_result_history (job_name, run_started_at, run_finished_at, errors) values ('zz-pgtap-other-job', now() - interval '2 days', now() - interval '2 days', 0) $$));
insert into t_res values ('srh_update', pg_temp.try($$ update public.cron_run_result_history set errors = 0 where job_name = 'zz-pgtap-other-job' and returned = 4 $$));
insert into t_res values ('srh_delete', pg_temp.try($$ delete from public.cron_run_result_history where job_name = 'zz-pgtap-other-job' and run_started_at = now() - interval '2 days' $$));
insert into t_res values ('srh_dup', pg_temp.try($$ insert into public.cron_run_result_history (job_name, run_started_at, run_finished_at, errors) values ('zz-pgtap-other-job', now() - interval '1 day', now(), 0) $$));
reset role;
select is((select v from t_res where k = 'sr_select'), 'ok', 'F1 service_role can SELECT cron_run_results');
select is((select v from t_res where k = 'sr_insert'), 'ok', 'F2 service_role can INSERT cron_run_results');
select is((select v from t_res where k = 'sr_update'), 'ok', 'F3 service_role can UPDATE cron_run_results');
select is((select v from t_res where k = 'sr_delete'), 'ok', 'F4 service_role can DELETE cron_run_results');
select is((select v from t_res where k = 'sr_exec'), 'ok', 'F5 service_role can EXECUTE the job');
select is((select v from t_res where k = 'srh_select'), 'ok', 'F6 service_role can SELECT the history');
select is((select v from t_res where k = 'srh_insert'), 'ok', 'F7 service_role can INSERT into the history');
select is((select v from t_res where k = 'srh_update'), 'ok', 'F8 service_role can UPDATE the history');
select is((select v from t_res where k = 'srh_delete'), 'ok', 'F9 service_role can DELETE from the history');
select is((select left(v, 5) from t_res where k = 'srh_dup'), '23505', 'F10 the same job and run start twice is a duplicate key in the history (one row per run)');

-- anon and authenticated: denied on every verb of both tables and on EXECUTE (42501: no table grant, no function grant)
set local role anon;
insert into t_res values ('anon_select', pg_temp.try($$ select count(*) from public.cron_run_results $$));
insert into t_res values ('anon_insert', pg_temp.try($$ insert into public.cron_run_results (job_name, run_started_at, run_finished_at, errors) values ('zz-pgtap-other-job', now(), now(), 0) $$));
insert into t_res values ('anon_update', pg_temp.try($$ update public.cron_run_results set errors = 0 $$));
insert into t_res values ('anon_delete', pg_temp.try($$ delete from public.cron_run_results $$));
insert into t_res values ('anon_exec', pg_temp.try($$ select public.cron_return_due_borrowed() $$));
insert into t_res values ('anonh_select', pg_temp.try($$ select count(*) from public.cron_run_result_history $$));
insert into t_res values ('anonh_insert', pg_temp.try($$ insert into public.cron_run_result_history (job_name, run_started_at, run_finished_at, errors) values ('zz-pgtap-other-job', now(), now(), 0) $$));
insert into t_res values ('anonh_update', pg_temp.try($$ update public.cron_run_result_history set errors = 0 $$));
insert into t_res values ('anonh_delete', pg_temp.try($$ delete from public.cron_run_result_history $$));
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a9a9a9a9-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into t_res values ('auth_select', pg_temp.try($$ select count(*) from public.cron_run_results $$));
insert into t_res values ('auth_insert', pg_temp.try($$ insert into public.cron_run_results (job_name, run_started_at, run_finished_at, errors) values ('zz-pgtap-other-job', now(), now(), 0) $$));
insert into t_res values ('auth_update', pg_temp.try($$ update public.cron_run_results set errors = 0 $$));
insert into t_res values ('auth_delete', pg_temp.try($$ delete from public.cron_run_results $$));
insert into t_res values ('auth_exec', pg_temp.try($$ select public.cron_return_due_borrowed() $$));
insert into t_res values ('authh_select', pg_temp.try($$ select count(*) from public.cron_run_result_history $$));
insert into t_res values ('authh_insert', pg_temp.try($$ insert into public.cron_run_result_history (job_name, run_started_at, run_finished_at, errors) values ('zz-pgtap-other-job', now(), now(), 0) $$));
insert into t_res values ('authh_update', pg_temp.try($$ update public.cron_run_result_history set errors = 0 $$));
insert into t_res values ('authh_delete', pg_temp.try($$ delete from public.cron_run_result_history $$));
reset role;
select set_config('request.jwt.claims', '', true);
select is((select string_agg(k || '=' || left(v, 5), ' ' order by k) from t_res where k like 'anon\_%'),
          'anon_delete=42501 anon_exec=42501 anon_insert=42501 anon_select=42501 anon_update=42501', 'F11 anon is denied SELECT, INSERT, UPDATE, DELETE and EXECUTE (cron_run_results)');
select is((select string_agg(k || '=' || left(v, 5), ' ' order by k) from t_res where k like 'anonh\_%'),
          'anonh_delete=42501 anonh_insert=42501 anonh_select=42501 anonh_update=42501', 'F12 anon is denied SELECT, INSERT, UPDATE, DELETE (history)');
select is((select string_agg(k || '=' || left(v, 5), ' ' order by k) from t_res where k like 'auth\_%'),
          'auth_delete=42501 auth_exec=42501 auth_insert=42501 auth_select=42501 auth_update=42501', 'F13 authenticated is denied SELECT, INSERT, UPDATE, DELETE and EXECUTE (cron_run_results)');
select is((select string_agg(k || '=' || left(v, 5), ' ' order by k) from t_res where k like 'authh\_%'),
          'authh_delete=42501 authh_insert=42501 authh_select=42501 authh_update=42501', 'F14 authenticated is denied SELECT, INSERT, UPDATE, DELETE (history)');
select is((select count(*)::int from public.cron_run_result_history where job_name = 'zz-pgtap-other-job'), 2, 'F15 the denied statements changed nothing (the other job still has its two history rows)');
select is(has_table_privilege('anon', 'public.cron_run_result_history', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')::text
          || has_table_privilege('authenticated', 'public.cron_run_result_history', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')::text
          || (select count(*) from pg_policy where polrelid = 'public.cron_run_result_history'::regclass)::text
          || (select count(*) from pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) x where c.oid = 'public.cron_run_result_history'::regclass and x.grantee = 0)::text,
          'falsefalse00', 'F16 history: no session privilege, no PUBLIC grant, no policy');
select is(has_table_privilege('anon', 'public.cron_run_results', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')::text
          || has_table_privilege('authenticated', 'public.cron_run_results', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')::text
          || (select count(*) from pg_policy where polrelid = 'public.cron_run_results'::regclass)::text
          || (select relrowsecurity from pg_class where oid = 'public.cron_run_results'::regclass)::text, 'falsefalse0true',
  'F17 cron_run_results: no session privilege, no policy, RLS on (unchanged)');
select is((select p.prosecdef::text || '|' || array_to_string(p.proconfig, ',') || '|' || has_function_privilege('service_role', p.oid, 'EXECUTE')::text
                  || has_function_privilege('anon', p.oid, 'EXECUTE')::text || has_function_privilege('authenticated', p.oid, 'EXECUTE')::text
             from pg_proc p where p.oid = 'public.cron_return_due_borrowed()'::regprocedure),
          'true|search_path=public, pg_temp|truefalsefalse', 'F18 the job stays SECURITY DEFINER with the pinned search_path, EXECUTE for service_role only');
select is((select count(*)::int from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x where p.oid = 'public.cron_return_due_borrowed()'::regprocedure and x.grantee = 0), 0,
  'F19 PUBLIC has no EXECUTE on the job');
select is((select count(*)::int from pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) x where c.oid = 'public.cron_run_results'::regclass and x.grantee = 0), 0,
  'F20 PUBLIC has no privilege on cron_run_results');

select * from finish();
rollback;
