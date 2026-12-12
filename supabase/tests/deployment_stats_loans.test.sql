-- Proof for PR 4b migration D (supabase/migrations/20261118120300_stats_loan_return_filed.sql, hunk C9): the two daily figures
-- `loans_started` and `loans_returned` (compute_deployment_stats section 1f, helper _deployment_stat_loan_day_counts) and their targeted
-- history fill (_backfill_loan_figures). Run by `supabase test db`.
--   1. a loan started and returned the same day counts once in each; the neighbouring days show 0 / 0
--   2. the nightly cron's return and gm_return_borrowed's return both land on their PHT return day (returned +2)
--   3. a loan returned two days after it started: started on day 1, returned on day 3
--   4. cancelled / withdrawn / pending / needs_review / flagged loans, an import-filed return and a non-loan type are never counted, even
--      with returned_at set; a loan cancelled AFTER being returned drops out of both figures on recompute
--   5. PHT midnight: 15:59:59 UTC counts on the PHT day, 16:00:00 UTC on the next; effective_date decides "started", not created_at
--   6. zero floor: a quiet day from 2026-08-13 on writes two zero rows; before it a day without loans writes none, with a loan both
--   7. a loan changes no other metric for a guard already on duty; one filed for a guard coming from leave adds to movement_in as before
--   8. history fill: only the two keys are rewritten, equal to compute's rows; no other key moves; a second run changes nothing
--   9. grants: helper and fill are not executable by anon / authenticated (42501), executable by service_role; settings pinned
--  10. tripwire: the fill takes compute's per-day advisory lock key
-- Synthetic fixtures only (explicit instants and dates); everything rolls back. Keep `plan(n)` in step.
begin;
create extension if not exists pgtap with schema extensions;
select plan(51);

-- ---- fixtures ---------------------------------------------------------------------------------------------------------
insert into public.clients (id, name) values ('e8e8e8e8-0000-4000-8000-0000000000c2', 'pgtap-loanfig client');
insert into public.detachments (id, name, area, city, client_id, start_date, status, reliever_ratio) values
  ('e8e8e8e8-0000-4000-8000-0000000000b2', 'pgtap-loanfig detachment', 'NCR', 'Pgtap City', 'e8e8e8e8-0000-4000-8000-0000000000c2', '2025-01-01', 'operational', '4:1');
create function pg_temp.g(n int) returns uuid language sql as $f$ select ('e8e8e8e8-0000-4000-8000-0000000004' || lpad(n::text, 2, '0'))::uuid $f$;
create function pg_temp.m(n int) returns uuid language sql as $f$ select ('e8e8e8e8-0000-4000-8000-0000000005' || lpad(n::text, 2, '0'))::uuid $f$;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.g(n), 'guard', 'on_duty', 'e8e8e8e8-0000-4000-8000-0000000000b2', 'pgtap', 'loanfig' || n from generate_series(1, 20) n;
insert into auth.users (id, email, aud, role) values
  ('e8e8e8e8-0000-4000-8000-0000000000a1', 'pgtap-loanfig-admin@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active' where id = 'e8e8e8e8-0000-4000-8000-0000000000a1';

-- no audit entry of its own for a fixture loan (it would only add noise to the other metrics)
alter table public.guard_movement_reports disable trigger trg_guard_movement_audit;

-- loan n of guard `guard`: effective on `eff`, returned_at as given (NULL = open), type / status / prior status / created_at overridable
create function pg_temp.lf(n int, guard int, eff date, ret timestamptz default null, mt text default 'on_duty_borrowed', rs text default 'borrowed',
                           pstatus text default 'on_duty', created timestamptz default '2026-01-01 00:00+00', expected date default '2026-01-02') returns void language sql as $f$
  insert into public.guard_movement_reports (id, guard_id, detachment_id, prior_detachment_id, movement_type, effective_date, expected_return,
                                             review_status, applied_to_status, submitted_by, reviewed_at, prior_status, notes, created_at, returned_at,
                                             cancelled_at, cancelled_by, withdrawn_at, withdrawn_by)
  values (pg_temp.m(n), pg_temp.g(guard), 'e8e8e8e8-0000-4000-8000-0000000000b2', 'e8e8e8e8-0000-4000-8000-0000000000b2', mt, eff, expected,
          rs, true, '00000000-0000-0000-0000-0000000005a5', '2026-01-01 00:00+00', pstatus, 'pgtap lf ' || n, created, ret,
          case when rs = 'cancelled' then now() end, case when rs = 'cancelled' then 'e8e8e8e8-0000-4000-8000-0000000000a1'::uuid end,
          case when rs = 'withdrawn' then now() end, case when rs = 'withdrawn' then 'e8e8e8e8-0000-4000-8000-0000000000a1'::uuid end)
$f$;
create function pg_temp.reset() returns void language sql as $f$
  delete from public.guard_movement_reports where notes like 'pgtap lf %';
  update public.employees set status = 'on_duty' where id in (select pg_temp.g(n) from generate_series(1, 20) n);
$f$;
-- recompute one day and read its two loan rows: 'started=<n> returned=<n>', or 'none' when the day has no row of either key
create function pg_temp.fg(d date) returns text language plpgsql as $f$
declare v text;
begin
  perform public.compute_deployment_stats(d);
  select coalesce('started=' || max(value) filter (where metric_key = 'loans_started')::int || ' returned=' || max(value) filter (where metric_key = 'loans_returned')::int, 'none')
    into v from public.deployment_stat_daily where day = d and source = 'app' and metric_key in ('loans_started', 'loans_returned') and dim = 'total';
  return v;
end $f$;
create function pg_temp.fig(d date, k text) returns numeric language sql as $f$
  select coalesce(sum(value), 0) from public.deployment_stat_daily where day = d and metric_key = k and source = 'app' and dim = 'total'
$f$;
create function pg_temp.today() returns date language sql as $f$ select (now() at time zone 'Asia/Manila')::date $f$;
-- loans of the pipeline DB that are not this test's must not be picked up by a real cron call nor sit on a day under test
update public.guard_movement_reports set returned_at = '2000-01-01 00:00+00'
 where movement_type = 'on_duty_borrowed' and review_status = 'borrowed' and returned_at is null and (notes is null or notes not like 'pgtap lf %');
select pg_temp.reset();

-- ============================================================================================================
-- 1. started and returned the same day
-- ============================================================================================================
select pg_temp.lf(1, 1, date '2026-11-02', timestamptz '2026-11-02 03:00+00');
select is(pg_temp.fg(date '2026-11-02'), 'started=1 returned=1', '(1) a loan started and returned the same day counts once in each');
select is(pg_temp.fg(date '2026-11-01'), 'started=0 returned=0', '(1) the day before: both zero');
select is(pg_temp.fg(date '2026-11-03'), 'started=0 returned=0', '(1) the day after: both zero');
select is((select count(*)::int from public.deployment_stat_daily where day = date '2026-11-02' and source = 'app' and metric_key in ('loans_started', 'loans_returned')
              and dim = 'total' and estimated = 0), 2, '(1) one total row each, estimated 0');

-- ============================================================================================================
-- 2. both return paths land on their PHT return day
-- ============================================================================================================
select pg_temp.reset();
update public.employees set status = 'borrowed' where id in (pg_temp.g(2), pg_temp.g(3));
select pg_temp.lf(2, 2, date '2026-01-01', null);                                                              -- due: expected_return 2026-01-02, the nightly job returns it
select pg_temp.lf(3, 3, date '2026-01-01', null, expected => date '2999-01-01');                                -- not due: the admin presses Return now
create temp table t_f(k text primary key, v numeric);
grant all on t_f to authenticated;
select pg_temp.fg(pg_temp.today());
insert into t_f values ('ret0', pg_temp.fig(pg_temp.today(), 'loans_returned')), ('start0', pg_temp.fig(pg_temp.today(), 'loans_started'));
select is(public.cron_return_due_borrowed(), 1, '(2) fixture check: the nightly job returned the due loan');
create temp table t_r(k text primary key, reply jsonb);
grant all on t_r to authenticated;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"e8e8e8e8-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into t_r values ('rb', public.gm_return_borrowed(pg_temp.m(3)));
reset role;
select is((select reply->>'status' from t_r where k = 'rb'), 'returned', '(2) fixture check: the admin''s Return now returned the other loan');
select pg_temp.fg(pg_temp.today());
select is(pg_temp.fig(pg_temp.today(), 'loans_returned'), (select v from t_f where k = 'ret0') + 2, '(2) both returns are counted on the PHT day of their stamp (returned +2)');
select is(pg_temp.fig(pg_temp.today(), 'loans_started'), (select v from t_f where k = 'start0'), '(2) neither loan started today: started unchanged');

-- ============================================================================================================
-- 3. returned two days after it started
-- ============================================================================================================
select pg_temp.reset();
select pg_temp.lf(4, 4, date '2026-11-03', timestamptz '2026-11-05 03:00+00');
select is(pg_temp.fg(date '2026-11-03'), 'started=1 returned=0', '(3) start day: started only');
select is(pg_temp.fg(date '2026-11-04'), 'started=0 returned=0', '(3) the day between: nothing');
select is(pg_temp.fg(date '2026-11-05'), 'started=0 returned=1', '(3) return day: returned only');

-- ============================================================================================================
-- 4. rows that are never counted
-- ============================================================================================================
select pg_temp.reset();
select pg_temp.lf(5, 5, date '2026-11-06', timestamptz '2026-11-06 03:00+00', rs => 'cancelled');
select pg_temp.lf(6, 6, date '2026-11-06', timestamptz '2026-11-06 03:00+00', rs => 'withdrawn');
select pg_temp.lf(7, 7, date '2026-11-06', timestamptz '2026-11-06 03:00+00', rs => 'pending');
select pg_temp.lf(8, 8, date '2026-11-06', timestamptz '2026-11-06 03:00+00', rs => 'needs_review');
select pg_temp.lf(9, 9, date '2026-11-06', timestamptz '2026-11-06 03:00+00', rs => 'flagged');
select pg_temp.lf(10, 10, date '2026-11-06', timestamptz '2026-11-06 03:00+00', rs => 'acknowledged');          -- an import-filed return of a loan (the roster import files it acknowledged)
select pg_temp.lf(11, 11, date '2026-11-06', timestamptz '2026-11-06 03:00+00', mt => 'assignment_order', rs => 'acknowledged');   -- not a loan at all
select is(pg_temp.fg(date '2026-11-06'), 'started=0 returned=0', '(4) cancelled, withdrawn, pending, needs_review, flagged, acknowledged and non-loan rows are never counted');
select pg_temp.lf(12, 12, date '2026-11-06', timestamptz '2026-11-06 04:00+00');
select is(pg_temp.fg(date '2026-11-06'), 'started=1 returned=1', '(4) control: one real loan beside them is counted');
update public.guard_movement_reports set review_status = 'cancelled', cancelled_at = now(), cancelled_by = 'e8e8e8e8-0000-4000-8000-0000000000a1' where id = pg_temp.m(12);
select is(pg_temp.fg(date '2026-11-06'), 'started=0 returned=0', '(4) a loan cancelled AFTER being returned drops out of both figures on recompute');

-- ============================================================================================================
-- 5. PHT midnight, effective_date not created_at
-- ============================================================================================================
select pg_temp.reset();
select pg_temp.lf(13, 13, date '2026-11-08', timestamptz '2026-11-10 15:59:59+00');                              -- PHT 2026-11-10 23:59:59
select pg_temp.lf(14, 14, date '2026-11-08', timestamptz '2026-11-10 16:00:00+00');                              -- PHT 2026-11-11 00:00:00
select pg_temp.lf(15, 15, date '2026-11-11', null, created => timestamptz '2026-11-10 10:00+00');                -- created on PHT 11-10, effective 11-11
select is(pg_temp.fg(date '2026-11-10'), 'started=0 returned=1', '(5) 15:59:59 UTC (PHT 23:59:59) is returned on 11-10; nothing started on 11-10 although a loan was CREATED then');
select is(pg_temp.fg(date '2026-11-11'), 'started=1 returned=1', '(5) 16:00:00 UTC (PHT 00:00:00) is returned on 11-11; the loan effective 11-11 starts on 11-11');
select is(pg_temp.fg(date '2026-11-08'), 'started=2 returned=0', '(5) both loans started on their effective date');

-- ============================================================================================================
-- 6. the zero floor
-- ============================================================================================================
select pg_temp.reset();
select is((select public._deployment_stat_zero_floor()), date '2026-08-13', 'fixture check: the zero floor is 2026-08-13');
select is(pg_temp.fg(date '2026-09-20'), 'started=0 returned=0', '(6) a quiet day from the floor on writes both zero rows');
select is((select count(*)::int from public.deployment_stat_daily where day = date '2026-09-20' and source = 'app' and metric_key in ('loans_started', 'loans_returned')
              and dim = 'total' and value = 0 and estimated = 0), 2, '(6) value 0, estimated 0, source app, dim total');
select is(pg_temp.fg(date '2026-08-12'), 'none', '(6) the day before the floor with no loan writes neither key (the import-spread test''s 2026-08-12 stays at 0 app rows)');
select pg_temp.lf(16, 16, date '2026-08-10', timestamptz '2026-08-10 03:00+00');
select is(pg_temp.fg(date '2026-08-10'), 'started=1 returned=1', '(6) a pre-floor day WITH a loan writes both');

-- ============================================================================================================
-- 7. no other metric moves for a guard already on duty; a guard coming from leave still adds to movement_in
-- ============================================================================================================
select pg_temp.reset();
select pg_temp.fg(date '2026-11-14');
create temp table s7a as select metric_key, dim, value, estimated, source from public.deployment_stat_daily
 where day = date '2026-11-14' and metric_key not in ('loans_started', 'loans_returned');
select pg_temp.lf(17, 17, date '2026-11-14', timestamptz '2026-11-14 03:00+00');                                 -- the guard was on duty before the loan
select is(pg_temp.fg(date '2026-11-14'), 'started=1 returned=1', '(7) fixture check: the loan is counted');
create temp table s7b as select metric_key, dim, value, estimated, source from public.deployment_stat_daily
 where day = date '2026-11-14' and metric_key not in ('loans_started', 'loans_returned');
select is((select count(*)::int from ((select * from s7a except select * from s7b) union all (select * from s7b except select * from s7a)) x), 0,
  '(7) every other app row (movement_in, movement_out, status_change_unfiled, ...) is identical before and after adding the loan');
select pg_temp.fg(date '2026-11-15');
create temp table t_in(k text primary key, v numeric);
insert into t_in values ('before', pg_temp.fig(date '2026-11-15', 'movement_in'));
select pg_temp.lf(18, 18, date '2026-11-15', null, pstatus => 'on_sick_leave');                                  -- the guard came from sick leave
select is(pg_temp.fg(date '2026-11-15'), 'started=1 returned=0', '(7) the loan of a guard coming from leave is counted as started');
select ok(pg_temp.fig(date '2026-11-15', 'movement_in') > (select v from t_in where k = 'before'), '(7) and still adds to movement_in, as before this change');

-- ============================================================================================================
-- 8. history fill
-- ============================================================================================================
select pg_temp.reset();
select pg_temp.lf(21, 1, date '2026-11-02', timestamptz '2026-11-04 03:00+00');
select pg_temp.lf(22, 2, date '2026-11-03', timestamptz '2026-11-03 03:00+00');
select pg_temp.lf(23, 3, date '2026-11-05', null);
select pg_temp.lf(24, 4, date '2026-11-04', timestamptz '2026-11-10 16:00+00');
select pg_temp.lf(25, 5, date '2026-11-04', timestamptz '2026-11-09 03:00+00', rs => 'cancelled');
do $c$ declare d date; begin
  for d in select g::date from generate_series(date '2026-11-01', date '2026-11-12', interval '1 day') g loop perform public.compute_deployment_stats(d); end loop;
end $c$;
-- a marker row of another key that only a recompute would delete, and a stale value only a recompute would fix
insert into public.deployment_stat_daily (day, metric_key, dim, value, source) values (date '2026-11-05', 'zz_marker', 'total', 7, 'app');
create temp table s8_all as select day, metric_key, dim, value, estimated, source from public.deployment_stat_daily where day between date '2026-11-01' and date '2026-11-12';
create temp table s8_loans as select * from s8_all where metric_key in ('loans_started', 'loans_returned');
select is((select count(*)::int from s8_loans where dim = 'total'), 24, '(8) fixture check: the 12 days carry 24 total loan rows (the det: rows come on top)');
delete from public.deployment_stat_daily where day between date '2026-11-01' and date '2026-11-12' and source = 'app' and metric_key in ('loans_started', 'loans_returned');
select is(public._backfill_loan_figures(date '2026-11-01', date '2026-11-12'), 12, '(8) the fill reports the days it wrote');
select is((select count(*)::int from ((select * from s8_loans except select day, metric_key, dim, value, estimated, source from public.deployment_stat_daily
              where day between date '2026-11-01' and date '2026-11-12' and metric_key in ('loans_started', 'loans_returned'))
            union all (select day, metric_key, dim, value, estimated, source from public.deployment_stat_daily
              where day between date '2026-11-01' and date '2026-11-12' and metric_key in ('loans_started', 'loans_returned') except select * from s8_loans)) x), 0,
  '(8) the filled rows equal the ones compute wrote');
select is((select count(*)::int from ((select * from s8_all except select day, metric_key, dim, value, estimated, source from public.deployment_stat_daily
              where day between date '2026-11-01' and date '2026-11-12')
            union all (select day, metric_key, dim, value, estimated, source from public.deployment_stat_daily
              where day between date '2026-11-01' and date '2026-11-12' except select * from s8_all)) x), 0,
  '(8) the whole table for those days is identical: no other key moved, the marker survived');
create temp table s8_again as select day, metric_key, dim, value, estimated, source from public.deployment_stat_daily where day between date '2026-11-01' and date '2026-11-12';
select public._backfill_loan_figures(date '2026-11-01', date '2026-11-12');
select is((select count(*)::int from ((select * from s8_again except select day, metric_key, dim, value, estimated, source from public.deployment_stat_daily
              where day between date '2026-11-01' and date '2026-11-12')
            union all (select day, metric_key, dim, value, estimated, source from public.deployment_stat_daily
              where day between date '2026-11-01' and date '2026-11-12' except select * from s8_again)) x), 0, '(8) a second run changes nothing');
select pg_temp.lf(26, 6, date '2026-08-10', timestamptz '2026-08-10 03:00+00');
select is(public._backfill_loan_figures(date '2026-08-10', date '2026-08-12'), 1, '(8) before the floor only the day with a loan is written');
select is(public._backfill_loan_figures(date '2026-11-12', date '2026-11-01'), 0, '(8) an empty range writes nothing');
-- the fill never touches sheet / manual rows of the two keys
insert into public.deployment_stat_daily (day, metric_key, dim, value, source) values (date '2026-11-13', 'loans_started', 'total', 99, 'manual');
select public._backfill_loan_figures(date '2026-11-13', date '2026-11-13');
select is((select value from public.deployment_stat_daily where day = date '2026-11-13' and metric_key = 'loans_started' and source = 'manual'), 99::numeric, '(8) a manual row of the same key is left alone');

-- ============================================================================================================
-- 9. grants and settings
-- ============================================================================================================
select is(has_function_privilege('anon', 'public._deployment_stat_loan_day_counts(date)', 'EXECUTE'), false, '(9) helper: anon cannot execute');
select is(has_function_privilege('authenticated', 'public._deployment_stat_loan_day_counts(date)', 'EXECUTE'), false, '(9) helper: authenticated cannot execute');
select is(has_function_privilege('service_role', 'public._deployment_stat_loan_day_counts(date)', 'EXECUTE'), true, '(9) helper: service_role can execute');
select is(has_function_privilege('anon', 'public._backfill_loan_figures(date, date)', 'EXECUTE'), false, '(9) fill: anon cannot execute');
select is(has_function_privilege('authenticated', 'public._backfill_loan_figures(date, date)', 'EXECUTE'), false, '(9) fill: authenticated cannot execute');
select is(has_function_privilege('service_role', 'public._backfill_loan_figures(date, date)', 'EXECUTE'), true, '(9) fill: service_role can execute');
select is((select count(*)::int from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
            where p.oid in ('public._deployment_stat_loan_day_counts(date)'::regprocedure, 'public._backfill_loan_figures(date, date)'::regprocedure) and x.grantee = 0), 0,
  '(9) neither function has a PUBLIC grant');
select is((select prosecdef from pg_proc where oid = 'public._deployment_stat_loan_day_counts(date)'::regprocedure), false, '(9) helper is not SECURITY DEFINER');
select ok((select 'search_path=public' = any (proconfig) from pg_proc where oid = 'public._deployment_stat_loan_day_counts(date)'::regprocedure), '(9) helper pins search_path');
select ok((select prosecdef and 'search_path=public' = any (proconfig) from pg_proc where oid = 'public._backfill_loan_figures(date, date)'::regprocedure), '(9) fill is SECURITY DEFINER with a pinned search_path');
select ok((select 'lock_timeout=5s' = any (proconfig) and 'search_path=public' = any (proconfig) and prosecdef from pg_proc where oid = 'public.compute_deployment_stats(date)'::regprocedure),
  '(9) compute keeps SECURITY DEFINER, search_path = public and lock_timeout = 5s');
set local role authenticated;
select throws_ok($$select * from public._deployment_stat_loan_day_counts(date '2026-11-02')$$, '42501', null, '(9) authenticated calling the helper is refused with 42501');
select throws_ok($$select public._backfill_loan_figures(date '2026-11-01', date '2026-11-02')$$, '42501', null, '(9) authenticated calling the fill is refused with 42501');
reset role;
set local role anon;
select throws_ok($$select * from public._deployment_stat_loan_day_counts(date '2026-11-02')$$, '42501', null, '(9) anon calling the helper is refused with 42501');
reset role;

-- ============================================================================================================
-- 10. tripwire: the fill takes the lock compute takes
-- ============================================================================================================
select ok(pg_get_functiondef('public._backfill_loan_figures(date, date)'::regprocedure) like '%pg_advisory_xact_lock(hashtextextended(''compute_deployment_stats:'' || d, 0))%',
  '(10) the fill takes pg_advisory_xact_lock on compute''s per-day key');
select ok(pg_get_functiondef('public.compute_deployment_stats(date)'::regprocedure) like '%pg_advisory_xact_lock(hashtextextended(''compute_deployment_stats:'' || p_date, 0))%',
  '(10) compute still takes the same key (the two lock texts agree)');
select ok(pg_get_functiondef('public._backfill_loan_figures(date, date)'::regprocedure) not like '%compute_deployment_stats(%',
  '(10) the fill never calls compute_deployment_stats');

select * from finish();
rollback;
