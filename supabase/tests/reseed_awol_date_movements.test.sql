-- Proof for dating the roster import's AWOL movements by the sheet's AWOL Date
-- (supabase/migrations/20261103140100_reseed_awol_date_movements.sql). Run by `supabase test db`.
--   * _reseed_trusted_awol_date: the trust rule, each bound on both sides.
--   * _reseed_employees_run: a trusted AWOL Date becomes the movement's effective_date with the dated notes ending; a
--     future / before-last-status-change / before-employment-start / older-than-90-days / NULL date falls back to the run
--     date with today's wording; a non-AWOL out-status never takes the sheet date; dry run, apply and an immediate re-run
--     agree; the same-day duplicate check uses the chosen date; ACL and both SET clauses are unchanged.
-- Synthetic fixtures only (no addresses or names, deterministic uuids, pgtap guard codes 99001xx); everything rolls back.
-- The function creates ON COMMIT DROP temp tables, so each call in this single transaction is followed by dropping them.
begin;
create extension if not exists pgtap with schema extensions;
select plan(71);

-- an open synthetic import run for the apply calls below: an apply is tracked and dated (export day = the run's day)
create temp table t_apply_run (id bigint, d date);
with r as (insert into public.roster_import_runs (run_day, started_at) values ((now() at time zone 'Asia/Manila')::date, now()) returning run_id, run_day)
  insert into t_apply_run select run_id, run_day from r;

-- ---- fixtures ------------------------------------------------------------------------------------------------------
create temp table t_run as select (now() at time zone 'Asia/Manila')::date as d;

insert into public.clients (id, name) values ('b8b8b8b8-0000-4000-8000-0000000000c1', 'pgtap-rad client');
insert into public.detachments (id, name, area, city, client_id, start_date, status, reliever_ratio) values
  ('b8b8b8b8-0000-4000-8000-0000000000b1', 'pgtap-rad detachment', 'NCR', 'Pgtap City', 'b8b8b8b8-0000-4000-8000-0000000000c1', '2025-01-01', 'operational', '4:1');

-- 16 on_duty guards; start_off = days before the run date the employment started
create temp table t_g (n int primary key, id uuid, code text, start_off int);
insert into t_g
  select n, format('b8b8b8b8-0000-4000-8000-%s', lpad(n::text, 12, '0'))::uuid, '99001' || lpad(n::text, 2, '0'),
         case n when 4 then 20 when 14 then 300 else 400 end
    from generate_series(1, 16) n;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, guard_code, start_date)
  select g.id, 'guard', 'on_duty', 'b8b8b8b8-0000-4000-8000-0000000000b1', 'pgtap', 'rad' || g.n, g.code, (select d from t_run) - g.start_off
    from t_g g;

-- status history (the audit row the app writes on a status change); explicit PHT-noon timestamps
insert into public.employees_status_audit (employee_id, old_status, new_status, changed_at)
  select g.id, 'for_interview', 'on_duty', ((select d from t_run) - a.off + time '12:00') at time zone 'Asia/Manila'
    from (values (1, 30), (3, 3), (16, 7)) a(n, off) join t_g g on g.n = a.n;

-- guard 14 returned recently: employees.start_date is old, but the OPEN episode started 30 days ago
update public.employee_employment_episodes
   set start_date = (select d from t_run) - 30
 where employee_id = (select id from t_g where n = 14) and end_date is null;
select is((select start_date from public.employee_employment_episodes
            where employee_id = (select id from t_g where n = 14) and end_date is null),
          (select d from t_run) - 30, 'fixture: guard 14 has an open episode that started 30 days ago');

-- ---- 1. the trust rule ---------------------------------------------------------------------------------------------
select is(public._reseed_trusted_awol_date(null, '2026-06-30', null, null), null::date, 'rule: NULL AWOL Date is untrusted');
select is(public._reseed_trusted_awol_date('2026-07-01', '2026-06-30', null, null), null::date, 'rule: a date after the run date is untrusted');
select is(public._reseed_trusted_awol_date('2026-06-30', '2026-06-30', null, null), '2026-06-30'::date, 'rule: the run date itself is trusted');
select is(public._reseed_trusted_awol_date('2026-04-01', '2026-06-30', null, null), '2026-04-01'::date, 'rule: exactly 90 days before the run date is trusted');
select is(public._reseed_trusted_awol_date('2026-03-31', '2026-06-30', null, null), null::date, 'rule: 91 days before the run date is untrusted');
select is(public._reseed_trusted_awol_date('2026-06-09', '2026-06-30', '2026-06-10', null), null::date, 'rule: the day before the last status change is untrusted');
select is(public._reseed_trusted_awol_date('2026-06-10', '2026-06-30', '2026-06-10', null), '2026-06-10'::date, 'rule: the day of the last status change is trusted');
select is(public._reseed_trusted_awol_date('2026-06-09', '2026-06-30', null, '2026-06-10'), null::date, 'rule: before the employment start is untrusted');
select is(public._reseed_trusted_awol_date('2026-06-15', '2026-06-30', null, null), '2026-06-15'::date, 'rule: unknown status history and start leave only the date bounds');

-- ---- 2. one import: 14 guards move onto out-statuses --------------------------------------------------------------
create temp table t_res (k text primary key, r jsonb);
create temp table t_payload as
  select jsonb_build_array(
    jsonb_build_object('guard_code', '9900101', 'status', 'awol_unverified',  'awol_date', (select d - 5  from t_run)),  -- 1  trusted
    jsonb_build_object('guard_code', '9900102', 'status', 'awol_unverified',  'awol_date', (select d + 3  from t_run)),  -- 2  future
    jsonb_build_object('guard_code', '9900103', 'status', 'awol_unverified',  'awol_date', (select d - 10 from t_run)),  -- 3  before last status change (3 days ago)
    jsonb_build_object('guard_code', '9900104', 'status', 'awol_unverified',  'awol_date', (select d - 40 from t_run)),  -- 4  before employment start (20 days ago)
    jsonb_build_object('guard_code', '9900105', 'status', 'awol_unverified',  'awol_date', (select d - 120 from t_run)), -- 5  more than 90 days old
    jsonb_build_object('guard_code', '9900106', 'status', 'awol_unverified'),                                            -- 6  no AWOL Date
    jsonb_build_object('guard_code', '9900107', 'status', 'on_sick_leave',    'awol_date', (select d - 5  from t_run)),  -- 7  non-AWOL out-status with a date present
    jsonb_build_object('guard_code', '9900108', 'status', 'awol_confirmed',   'awol_date', (select d - 4  from t_run)),  -- 8  trusted
    jsonb_build_object('guard_code', '9900109', 'status', 'awol_notice_sent', 'awol_date', (select d - 2  from t_run)),  -- 9  trusted
    jsonb_build_object('guard_code', '9900110', 'status', 'awol_unverified',  'awol_date', (select d - 90 from t_run)),  -- 10 exactly 90 days
    jsonb_build_object('guard_code', '9900111', 'status', 'awol_unverified',  'awol_date', (select d - 91 from t_run)),  -- 11 91 days
    jsonb_build_object('guard_code', '9900114', 'status', 'awol_unverified',  'awol_date', (select d - 45 from t_run)),  -- 14 before the open episode started (30 days ago)
    jsonb_build_object('guard_code', '9900115', 'status', 'awol_unverified',  'awol_date', (select d      from t_run)),  -- 15 today
    jsonb_build_object('guard_code', '9900116', 'status', 'awol_unverified',  'awol_date', (select d - 7  from t_run))   -- 16 same day as the last status change
  ) as p;

insert into t_res select 'dry1', public._reseed_employees_run((select p from t_payload), false);
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;

select is((select (r->'movements'->>'would_file')::int from t_res where k = 'dry1'), 14, 'dry run: would_file counts all 14 moves');
select is((select (r->'movements'->>'would_awol_date')::int from t_res where k = 'dry1'), 6, 'dry run: would_awol_date counts only the 6 trusted AWOL Dates');
select is((select (r->'movements'->>'filed')::int from t_res where k = 'dry1'), 0, 'dry run: filed is 0');
select is((select (r->'movements'->>'awol_dated')::int from t_res where k = 'dry1'), 0, 'dry run: awol_dated is 0');
select is((select count(*)::int from public.guard_movement_reports where guard_id in (select id from t_g)), 0, 'dry run: no movement was written');

insert into t_res select 'apply1', public._reseed_employees_run((select p from t_payload), true, (select d from t_apply_run), (select id from t_apply_run));
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;

select is((select (r->'movements'->>'filed')::int from t_res where k = 'apply1'), 14, 'apply: filed matches the dry run would_file');
select is((select (r->'movements'->>'awol_dated')::int from t_res where k = 'apply1'), 6, 'apply: awol_dated matches the dry run would_awol_date');
select is((select count(*)::int from public.guard_movement_reports where guard_id in (select id from t_g)), 14, 'apply: 14 movement rows exist');
select is((select (r->'movements'->>'skipped_duplicate')::int from t_res where k = 'apply1'), 0, 'apply: nothing skipped as duplicate');
select is((select status from public.employees where id = (select id from t_g where n = 1)), 'awol_unverified', 'apply: the status itself was applied');

create temp view v_m as
  select g.n, m.movement_type, m.effective_date, m.notes, m.review_status, m.submitted_by
    from public.guard_movement_reports m join t_g g on g.id = m.guard_id;

-- trusted dates: the sheet date, the dated notes ending, any of the three AWOL statuses
select is((select notes from v_m where n = 1),
  'Auto-filed by roster reseed — sheet moved status on_duty → awol_unverified; effective date = sheet AWOL Date',
  'guard 1: trusted date, exact dated notes');
select is((select effective_date from v_m where n = 1), (select d - 5 from t_run), 'guard 1: effective_date is the AWOL Date');
select ok((select movement_type = 'awol_confirmed' and effective_date = (select d - 4 from t_run) and notes like '%; effective date = sheet AWOL Date' from v_m where n = 8),
  'guard 8: awol_confirmed takes the sheet date');
select ok((select movement_type = 'awol_notice_sent' and effective_date = (select d - 2 from t_run) and notes like '%; effective date = sheet AWOL Date' from v_m where n = 9),
  'guard 9: awol_notice_sent takes the sheet date');
select ok((select effective_date = (select d - 90 from t_run) and notes like '%; effective date = sheet AWOL Date' from v_m where n = 10),
  'guard 10: exactly 90 days old is dated by the sheet');
select ok((select effective_date = (select d from t_run) and notes like '%; effective date = sheet AWOL Date' from v_m where n = 15),
  'guard 15: an AWOL Date equal to the run date counts as sheet-dated');
select ok((select effective_date = (select d - 7 from t_run) and notes like '%; effective date = sheet AWOL Date' from v_m where n = 16),
  'guard 16: an AWOL Date on the day of the last status change is dated by the sheet');

-- untrusted dates and non-AWOL statuses keep today's behaviour
select is((select notes from v_m where n = 2),
  'Auto-filed by roster reseed — sheet moved status on_duty → awol_unverified; sheet carries no dates, effective date = reseed run date',
  'guard 2: a future date keeps today''s exact wording');
select is((select effective_date from v_m where n = 2), (select d from t_run), 'guard 2: a future date falls back to the run date');
select ok((select effective_date = (select d from t_run) and notes like '%sheet carries no dates, effective date = reseed run date' from v_m where n = 3),
  'guard 3: a date before the last status change falls back to the run date');
select ok((select effective_date = (select d from t_run) and notes like '%sheet carries no dates, effective date = reseed run date' from v_m where n = 4),
  'guard 4: a date before the employment start falls back to the run date');
select ok((select effective_date = (select d from t_run) and notes like '%sheet carries no dates, effective date = reseed run date' from v_m where n = 5),
  'guard 5: a date more than 90 days old falls back to the run date');
select ok((select effective_date = (select d from t_run) and notes like '%sheet carries no dates, effective date = reseed run date' from v_m where n = 6),
  'guard 6: no AWOL Date falls back to the run date');
select ok((select movement_type = 'on_sick_leave' and effective_date = (select d from t_run) and notes like '%sheet carries no dates, effective date = reseed run date' from v_m where n = 7),
  'guard 7: a non-AWOL out-status never takes the sheet date');
select ok((select effective_date = (select d from t_run) and notes like '%sheet carries no dates, effective date = reseed run date' from v_m where n = 11),
  'guard 11: 91 days old falls back to the run date');
select ok((select effective_date = (select d from t_run) and notes like '%sheet carries no dates, effective date = reseed run date' from v_m where n = 14),
  'guard 14: a date before the open episode started falls back to the run date');

select is((select count(*)::int from v_m where notes not like 'Auto-filed by roster reseed — sheet moved status on_duty → %'), 0,
  'every filed note still starts with the provenance prefix and status sentence');
select ok((select bool_and(review_status = 'acknowledged' and submitted_by = '00000000-0000-0000-0000-0000000005a5') from v_m),
  'every row is filed acknowledged by the system actor');

-- ---- 3. an immediate re-run files nothing ---------------------------------------------------------------------------
insert into t_res select 'rerun', public._reseed_employees_run((select p from t_payload), true, (select d from t_apply_run), (select id from t_apply_run));
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
select is((select (r->'movements'->>'filed')::int from t_res where k = 'rerun'), 0, 're-run: files nothing');
select is((select (r->'movements'->>'awol_dated')::int from t_res where k = 'rerun'), 0, 're-run: awol_dated is 0');
select is((select count(*)::int from v_m), 14, 're-run: still 14 movement rows');
insert into t_res select 'dry2', public._reseed_employees_run((select p from t_payload), false);
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
select is((select (r->'movements'->>'would_file')::int from t_res where k = 'dry2'), 0, 'a dry run after the apply would file nothing');

-- ---- 4. the same-day duplicate check uses the chosen date -----------------------------------------------------------
-- guard 12: a movement of the same type already exists ON the sheet date -> duplicate, skipped.
-- guard 13: one exists on the RUN date only; the sheet date is another day -> not a duplicate, filed.
insert into public.guard_movement_reports (guard_id, movement_type, detachment_id, effective_date, submitted_by, review_status, reviewer_id, reviewed_at)
  select g.id, 'awol_unverified', 'b8b8b8b8-0000-4000-8000-0000000000b1', (select d from t_run) - e.off,
         '00000000-0000-0000-0000-0000000005a5', 'acknowledged', '00000000-0000-0000-0000-0000000005a5', now()
    from (values (12, 3), (13, 0)) e(n, off) join t_g g on g.n = e.n;
create temp table t_payload2 as
  select jsonb_build_array(
    jsonb_build_object('guard_code', '9900112', 'status', 'awol_unverified', 'awol_date', (select d - 3 from t_run)),
    jsonb_build_object('guard_code', '9900113', 'status', 'awol_unverified', 'awol_date', (select d - 6 from t_run))
  ) as p;
insert into t_res select 'dry3', public._reseed_employees_run((select p from t_payload2), false);
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
select is((select (r->'movements'->>'would_file')::int from t_res where k = 'dry3'), 1, 'duplicate check: dry run would file only the guard with no row on the chosen date');
select is((select (r->'movements'->>'skipped_duplicate')::int from t_res where k = 'dry3'), 1, 'duplicate check: dry run counts the row on the sheet date as a duplicate');
select is((select (r->'movements'->>'would_awol_date')::int from t_res where k = 'dry3'), 1, 'duplicate check: dry run would_awol_date counts only rows it would file');
insert into t_res select 'apply3', public._reseed_employees_run((select p from t_payload2), true, (select d from t_apply_run), (select id from t_apply_run));
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
select is((select (r->'movements'->>'filed')::int from t_res where k = 'apply3'), 1, 'duplicate check: apply files the same single row');
select is((select (r->'movements'->>'awol_dated')::int from t_res where k = 'apply3'), 1, 'duplicate check: apply awol_dated matches');
select is((select count(*)::int from v_m where n = 12), 1, 'duplicate check: guard 12 still has exactly one row');
select is((select array_agg(effective_date order by effective_date) from v_m where n = 13),
  array[(select d - 6 from t_run), (select d from t_run)], 'duplicate check: guard 13 got a row on the sheet date next to the one on the run date');

create temp view v_m2 as
  select g.n, m.movement_type, m.effective_date, m.review_status, m.applied_to_status
    from public.guard_movement_reports m join t_g g on g.id = m.guard_id;
-- ---- 4b. #1753: a cancelled / withdrawn row of the same guard + type + date is not a duplicate -------------------------------------
-- Failure caught: the import skipped a guard's out-movement as "duplicate" because of a movement an admin had cancelled or withdrawn, yet the
-- guard's status still flipped, leaving the guard out with no live record (a status-only row on Out Guards).
-- guard 17: a CANCELLED sick-leave row on the run date; guard 19: a WITHDRAWN one; guard 18: a live (acknowledged) one = still a duplicate.
insert into t_g select n, format('b8b8b8b8-0000-4000-8000-%s', lpad(n::text, 12, '0'))::uuid, '99001' || lpad(n::text, 2, '0'), 400 from generate_series(17, 19) n;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, guard_code, start_date)
  select g.id, 'guard', 'on_duty', 'b8b8b8b8-0000-4000-8000-0000000000b1', 'pgtap', 'rad' || g.n, g.code, (select d from t_run) - g.start_off
    from t_g g where g.n in (17, 18, 19);
insert into public.guard_movement_reports (guard_id, movement_type, detachment_id, effective_date, submitted_by, review_status, reviewer_id, reviewed_at, applied_to_status)
  select g.id, 'on_sick_leave', 'b8b8b8b8-0000-4000-8000-0000000000b1', (select d from t_run),
         '00000000-0000-0000-0000-0000000005a5', e.st, '00000000-0000-0000-0000-0000000005a5', now(), e.st = 'acknowledged'
    from (values (17, 'cancelled'), (18, 'acknowledged'), (19, 'withdrawn')) e(n, st) join t_g g on g.n = e.n;
create temp table t_payload3 as
  select jsonb_build_array(
    jsonb_build_object('guard_code', '9900117', 'status', 'on_sick_leave'),
    jsonb_build_object('guard_code', '9900118', 'status', 'on_sick_leave'),
    jsonb_build_object('guard_code', '9900119', 'status', 'on_sick_leave')
  ) as p;
insert into t_res select 'dry4', public._reseed_employees_run((select p from t_payload3), false);
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
select is((select (r->'movements'->>'would_file')::int from t_res where k = 'dry4'), 2,
  'reseed_cancelled_match_files_movement: the dry run would file the guards whose only match is cancelled / withdrawn');
select is((select (r->'movements'->>'skipped_duplicate')::int from t_res where k = 'dry4'), 1,
  'reseed_live_match_still_skipped: the dry run counts only the live match as a duplicate (deny side)');
insert into t_res select 'apply4', public._reseed_employees_run((select p from t_payload3), true, (select d from t_apply_run), (select id from t_apply_run));
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
select is((select (r->'movements'->>'filed')::int from t_res where k = 'apply4'), 2, 'reseed_cancelled_match_files_movement: apply files one new out-movement per cancelled / withdrawn match');
select is((select (r->'movements'->>'skipped_duplicate')::int from t_res where k = 'apply4'), 1, 'reseed_live_match_still_skipped: apply skips only the live match, and the dry run agreed');
select results_eq($$ select n, count(*)::int, count(*) filter (where review_status = 'acknowledged' and applied_to_status)::int
                       from v_m2 where n in (17, 18, 19) group by n order by n $$,
  $$ values (17, 2, 1), (18, 1, 1), (19, 2, 1) $$,
  'reseed_cancelled_match_files_movement: guards 17 / 19 hold the old void row plus one new live row; guard 18 (live match) got no second row');
select is((select count(*)::int from public.employees where id in (select id from t_g where n in (17, 18, 19)) and status = 'on_sick_leave'), 3,
  'the status flipped for all three, so each guard is now backed by a live row (none left status-only)');
insert into t_res select 'rerun4', public._reseed_employees_run((select p from t_payload3), true, (select d from t_apply_run), (select id from t_apply_run));
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
select is((select (r->'movements'->>'filed')::int from t_res where k = 'rerun4'), 0, 'an immediate re-run files nothing (the new live rows now count as duplicates)');
select is((select count(*)::int from v_m2 where n in (17, 18, 19)), 5, 're-run: still 5 rows, nothing doubled');
select is((select count(*)::int from regexp_matches(lower((select prosrc from pg_proc where oid = 'public._reseed_employees_run(jsonb, boolean, date, bigint)'::regprocedure)),
                                                    'r\.duplicate_of is null\s+and r\.review_status not in \(''cancelled'', ''withdrawn''\)', 'g')), 2,
  'both import duplicate checks (the dry-run count and the apply NOT EXISTS) carry the cancelled / withdrawn filter');

-- ---- 5. ACL and settings unchanged --------------------------------------------------------------------------------
select is((select p.prosecdef from pg_proc p where p.oid = 'public._reseed_employees_run(jsonb, boolean, date, bigint)'::regprocedure), true, 'the reseed function is still SECURITY DEFINER');
select is((select array_agg(c order by c) from pg_proc p, unnest(p.proconfig) c where p.oid = 'public._reseed_employees_run(jsonb, boolean, date, bigint)'::regprocedure),
  array['search_path=public', 'statement_timeout=600s'], 'both SET clauses (search_path, statement_timeout) are still pinned');
select is((select array_agg(a::text order by a::text) from pg_proc p, unnest(p.proacl) a where p.oid = 'public._reseed_employees_run(jsonb, boolean, date, bigint)'::regprocedure),
  array['postgres=X/postgres', 'service_role=X/postgres'], 'the reseed function ACL is exactly postgres + service_role');
select is(has_function_privilege('service_role', 'public._reseed_employees_run(jsonb, boolean, date, bigint)', 'execute'), true, 'service_role can run the reseed function');
select is(has_function_privilege('anon', 'public._reseed_employees_run(jsonb, boolean, date, bigint)', 'execute'), false, 'anon cannot run the reseed function');
select is(has_function_privilege('authenticated', 'public._reseed_employees_run(jsonb, boolean, date, bigint)', 'execute'), false, 'authenticated cannot run the reseed function');
select is((select array_agg(a::text order by a::text) from pg_proc p, unnest(p.proacl) a where p.oid = 'public._reseed_trusted_awol_date(date, date, date, date)'::regprocedure),
  array['postgres=X/postgres', 'service_role=X/postgres'], 'the trust-rule helper ACL is exactly postgres + service_role');
select is((select p.prosecdef from pg_proc p where p.oid = 'public._reseed_trusted_awol_date(date, date, date, date)'::regprocedure), false, 'the trust-rule helper is SECURITY INVOKER');
select is((select array_agg(c order by c) from pg_proc p, unnest(p.proconfig) c where p.oid = 'public._reseed_trusted_awol_date(date, date, date, date)'::regprocedure),
  array['search_path=public'], 'the trust-rule helper pins its search_path');
select ok((select p.prosrc like '%Auto-filed by roster reseed%' from pg_proc p where p.oid = 'public._reseed_employees_run(jsonb, boolean, date, bigint)'::regprocedure),
  'the reseed function still files the "Auto-filed by roster reseed" text the import-provenance trigger keys on');

-- ---- the import's stamps (20261108120100): every flip and every movement of a chunk carries ONE stamp taken after the row locks ----
select ok((select count(*) > 0 from public.guard_movement_reports m where m.guard_id in (select id from t_g) and m.notes like 'Auto-filed by roster reseed%'),
  'stamps: fixture: the import filed movements for the fixture guards');
select is((select count(*)::int from public.guard_movement_reports m where m.guard_id in (select id from t_g) and m.notes like 'Auto-filed by roster reseed%'
             and (m.created_at <= now() or m.reviewed_at is distinct from m.created_at)), 0,
  'stamps: every import movement has created_at = reviewed_at, later than the transaction start (it is stamped after the locks, not at now())');
select is((select count(*)::int from public.guard_movement_reports m where m.guard_id in (select id from t_g) and m.notes like 'Auto-filed by roster reseed%'
             and not exists (select 1 from public.employees_status_audit a where a.employee_id = m.guard_id and a.changed_by is null and a.changed_at = m.created_at)), 0,
  'stamps: and the status flip behind each one carries that same stamp');

select * from finish();
rollback;
