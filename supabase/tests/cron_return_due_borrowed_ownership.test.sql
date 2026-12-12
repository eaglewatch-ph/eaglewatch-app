-- Proof for the nightly auto-return on the ONE return rule (PR 4b, migration C of 4b: 20261118120200_cron_return_due_borrowed_ownership.sql;
-- plan decisions O11, O17, O18, O20, O25 and the rebase decision B9). Run by `supabase test db`.
--
-- Under test: public.cron_return_due_borrowed() RETURNS integer (SECURITY DEFINER, service_role only). Per guard (ORDER BY guard_id), inside
-- the guard's own BEGIN .. EXCEPTION block: lock the employee row, then the guard's open loans (FOR NO KEY UPDATE SKIP LOCKED, a busy guard
-- is skipped), then
--   * the guard's ONLY open loan is restorable (O20 (b) prior_status not NULL / 'borrowed', (c) the employee row is in the loan's state)
--     and the home store is open (B9: gm_closed_store_conflict says nothing) -> the guard goes back, the loan is stamped, NO notice;
--   * the same loan but the home store is terminated (B9) -> loan stamped, guard untouched, notice reason not_moved;
--   * the sole loan is not restorable -> loan stamped, guard untouched, notice not_moved;
--   * two or more open loans -> the DUE ones stamped, guard untouched, notice several_loans;
--   one notice per guard per run, constant text, registry kill-switch. The return value counts only loans actually stamped.
--
-- Section 5b (#1923, 20261122120000_cron_return_due_borrowed_error_report.sql): the failures are counted, logged once and ONE admin notice
-- (deployment.loan_return_errors) is written in its own sub-block; the returns that succeeded are never rolled back by the report.
--
-- Synthetic fixtures only; everything (including the migration-independent stubs below) rolls back. Keep plan(n) in step.
begin;
create extension if not exists pgtap with schema extensions;
select plan(121);

-- ---- fixtures, created as the privileged connection -------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('a8a8a8a8-0000-4000-8000-0000000000a1', 'pgtap-crb-admin@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active' where id = 'a8a8a8a8-0000-4000-8000-0000000000a1';

insert into public.clients (id, name) values ('c8c8c8c8-0000-4000-8000-000000000001', 'pgTAP CRB Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d8d8d8d8-0000-4000-8000-000000000001', 'pgTAP CRB Host',  'NCR', 'Pgtap City', 'c8c8c8c8-0000-4000-8000-000000000001', '2025-01-01'),
  ('d8d8d8d8-0000-4000-8000-000000000002', 'pgTAP CRB Home',  'NCR', 'Pgtap City', 'c8c8c8c8-0000-4000-8000-000000000001', '2025-01-01'),
  ('d8d8d8d8-0000-4000-8000-000000000004', 'pgTAP CRB Other', 'NCR', 'Pgtap City', 'c8c8c8c8-0000-4000-8000-000000000001', '2025-01-01');
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date)
values ('d8d8d8d8-0000-4000-8000-000000000003', 'pgTAP CRB Closed', 'NCR', 'Pgtap City', 'c8c8c8c8-0000-4000-8000-000000000001',
        '2025-01-01', 'terminated', '2026-10-31');

create function pg_temp.g(n int)      returns uuid language sql immutable as $f$ select ('e8e8e8e8-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.lid(n int, k int) returns uuid language sql immutable as $f$ select ('f8f8f8f8-0000-4000-8000-' || lpad((n * 10 + k)::text, 12, '0'))::uuid $f$;
create function pg_temp.sid(p_label text) returns uuid language sql immutable as $f$
  select case p_label when 'host' then 'd8d8d8d8-0000-4000-8000-000000000001'::uuid when 'home' then 'd8d8d8d8-0000-4000-8000-000000000002'::uuid
                      when 'closed' then 'd8d8d8d8-0000-4000-8000-000000000003'::uuid when 'other' then 'd8d8d8d8-0000-4000-8000-000000000004'::uuid end
$f$;
-- guard n (names are deliberately recognisable so a notice can be searched for them)
create function pg_temp.mkg(n int, p_status text, p_store text) returns void language sql as $f$
  insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, guard_code)
  values (pg_temp.g(n), 'guard', p_status, pg_temp.sid(p_store), 'Zelda', 'Quixote' || n, 'PGTAPCRB' || lpad(n::text, 3, '0'))
$f$;
-- loan k of guard n. Defaults: an open, applied, DUE on_duty_borrowed loan from home (prior_status on_duty) to host.
create function pg_temp.mkl(n int, k int, p_pstatus text default 'on_duty', p_prior text default 'home', p_to text default 'host',
                            p_exp date default date '2020-01-01', p_returned boolean default false, p_created timestamptz default null) returns void language sql as $f$
  insert into public.guard_movement_reports
    (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, prior_status,
     prior_detachment_id, borrowed_to_detachment_id, expected_return, returned_at, created_at)
  values (pg_temp.lid(n, k), 'a8a8a8a8-0000-4000-8000-0000000000a1', pg_temp.g(n), 'd8d8d8d8-0000-4000-8000-000000000002', 'on_duty_borrowed',
          date '2019-12-01' + k, 'borrowed', true, p_pstatus, pg_temp.sid(p_prior), pg_temp.sid(p_to), p_exp,
          case when p_returned then '2019-12-31T00:00:00Z'::timestamptz end, coalesce(p_created, now()))
$f$;
create function pg_temp.emp(n int) returns jsonb language sql as $f$ select to_jsonb(e) from public.employees e where e.id = pg_temp.g(n) $f$;
-- 'guard status|guard store' and 'loan k returned?'
create function pg_temp.at(n int) returns text language sql as $f$
  select e.status || '|' || coalesce(case e.detachment_id when 'd8d8d8d8-0000-4000-8000-000000000001' then 'host' when 'd8d8d8d8-0000-4000-8000-000000000002' then 'home'
                                                          when 'd8d8d8d8-0000-4000-8000-000000000003' then 'closed' when 'd8d8d8d8-0000-4000-8000-000000000004' then 'other' end, '-')
    from public.employees e where e.id = pg_temp.g(n)
$f$;
create function pg_temp.done(n int, k int default 1) returns boolean language sql as $f$
  select returned_at is not null from public.guard_movement_reports where id = pg_temp.lid(n, k)
$f$;
create function pg_temp.notices(n int) returns text language sql as $f$
  select coalesce(string_agg(payload->>'reason', ',' order by payload->>'reason'), '-') from public.admin_notifications
   where type = 'deployment.loan_return_check' and resource_id = pg_temp.g(n)
$f$;
create function pg_temp.as_user(p_sub text) returns void language sql as $f$
  select set_config('request.jwt.claims', '{"sub":"' || p_sub || '","role":"authenticated"}', true)
$f$;
create temp table t_run(k text primary key, v int);
create temp table t_pre(k text primary key, v jsonb);
grant all on t_run, t_pre to authenticated, service_role, anon;

-- loans of the pipeline DB that are not this test's must not be picked up by the real cron call (nothing of ours exists yet)
update public.guard_movement_reports set returned_at = '2000-01-01 00:00+00'
 where movement_type = 'on_duty_borrowed' and review_status = 'borrowed' and returned_at is null;
delete from public.admin_notifications where type = 'deployment.loan_return_check';

-- ===== 1. shape, grants, the registry row ==================================================================================
select has_function('public', 'cron_return_due_borrowed', array[]::text[], 'the function exists');
select is((select prorettype::regtype::text from pg_proc where oid = 'public.cron_return_due_borrowed()'::regprocedure), 'integer', 'it returns integer');
select is((select prosecdef from pg_proc where oid = 'public.cron_return_due_borrowed()'::regprocedure), true, 'it stays SECURITY DEFINER');
select is((select proconfig from pg_proc where oid = 'public.cron_return_due_borrowed()'::regprocedure), array['search_path=public, pg_temp'],
          'proconfig is exactly search_path = public, pg_temp (the one deliberate header change from public)');
select is(has_function_privilege('service_role', 'public.cron_return_due_borrowed()', 'EXECUTE'), true, 'service_role can execute');
select is(has_function_privilege('anon', 'public.cron_return_due_borrowed()', 'EXECUTE'), false, 'anon cannot execute');
select is(has_function_privilege('authenticated', 'public.cron_return_due_borrowed()', 'EXECUTE'), false, 'authenticated cannot execute');
select is((select count(*)::int from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
            where p.oid = 'public.cron_return_due_borrowed()'::regprocedure and x.grantee = 0), 0, 'PUBLIC has no EXECUTE');
set local role authenticated;
select throws_ok($$ select public.cron_return_due_borrowed() $$, '42501', null, 'authenticated gets 42501');
reset role;
set local role anon;
select throws_ok($$ select public.cron_return_due_borrowed() $$, '42501', null, 'anon gets 42501');
reset role;
select is((select count(*)::int from cron.job where jobname = 'borrowed-auto-return' and command like '%cron_return_due_borrowed%'), 1,
          'the existing borrowed-auto-return schedule still calls it (not repeated here)');

select is((select row(enabled, channels, topic, severity, action_required, mandatory, route_via_registry)::text
             from public.notification_registry where source = 'admin' and key = 'deployment.loan_return_check'),
          '(t,{in_app},Deployment,medium,t,f,f)', 'registry row: enabled, in_app only, topic Deployment, medium, action required, mutable, not routed via registry');
select is((select audience from public.notification_registry where source = 'admin' and key = 'deployment.loan_return_check'),
          '[{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"},{"t":"department_manager_global"},{"t":"owner"}]'::jsonb,
          'registry audience = the Deployment admin / manager set of the AWOL kinds');

-- the busy-guard locking cannot run in one transaction: pin the text (the parity vitest pins it too). Runtime behaviour is unproven (O6).
create temp table t_src as select p.prosrc as src from pg_proc p where p.oid = 'public.cron_return_due_borrowed()'::regprocedure;
select cmp_ok((select (length(src) - length(replace(src, 'FOR NO KEY UPDATE SKIP LOCKED', ''))) / length('FOR NO KEY UPDATE SKIP LOCKED') from t_src), '>=', 2,
              'the employee select AND the loan lock loop both take FOR NO KEY UPDATE SKIP LOCKED');
select ok((select src ~ 'ORDER BY guard_id' and src ~ 'ORDER BY m\.id' from t_src), 'guards are visited ORDER BY guard_id, loans locked ORDER BY m.id (stable lock order)');
select ok((select src !~* 'count\(\*\)[^;]*FOR NO KEY UPDATE' and src ~ 'v_ids := v_ids \|\|' from t_src), 'the lock loop collects ids into an array (never count(*) .. FOR UPDATE)');
select ok((select src ~ 'cardinality\(v_ids\) < v_open' and src ~ 'v_skipped' and src ~ 'RAISE LOG' from t_src),
          'a guard with fewer locked loans than open loans is skipped, and the number of skipped guards is logged');
select ok((select position('FROM public.employees e WHERE e.id = g.guard_id FOR NO KEY UPDATE SKIP LOCKED' in src)
                 < position('ORDER BY m.id' in src)
              and position('ORDER BY m.id' in src) < position('gm_closed_store_conflict' in src) from t_src),
          'lock order: employee row, then the loans, then (inside the closed-store helper) the store row');
select ok((select (length(src) - length(replace(src, 'RAISE EXCEPTION', ''))) / length('RAISE EXCEPTION')
                = (length(src) - length(replace(src, 'ERRCODE', ''))) / length('ERRCODE') from t_src),
          'every RAISE EXCEPTION carries an explicit ERRCODE');
select ok((select src !~ 'USING ERRCODE = ''P0001''' from t_src), 'and none of them is P0001');

-- ===== 2. one run, many guards ==============================================================================================
-- g1 plain: sole due loan, prior_status on_duty, guard in the loan's state (borrowed at host)  -> restored home, no notice
select pg_temp.mkg(1, 'borrowed', 'host');  select pg_temp.mkl(1, 1);
-- g2 sole loan, prior_status 'borrowed' (a snapshot of someone already out)                     -> stamped, not_moved
select pg_temp.mkg(2, 'borrowed', 'host');  select pg_temp.mkl(2, 1, 'borrowed');
-- g3 resigned / g4 on leave / g5 moved by an Assignment Order (on duty elsewhere) / g6 borrowed elsewhere / g7 NULL snapshot
select pg_temp.mkg(3, 'resigned', 'host');          select pg_temp.mkl(3, 1);
select pg_temp.mkg(4, 'on_vacation_leave', 'host'); select pg_temp.mkl(4, 1);
select pg_temp.mkg(5, 'on_duty', 'other');          select pg_temp.mkl(5, 1);
select pg_temp.mkg(6, 'borrowed', 'other');         select pg_temp.mkl(6, 1);
select pg_temp.mkg(7, 'borrowed', 'host');          select pg_temp.mkl(7, 1, null);
-- g8 several (i): a due loan and a NEWER open loan that is not due
select pg_temp.mkg(8, 'borrowed', 'host');  select pg_temp.mkl(8, 1);  select pg_temp.mkl(8, 2, 'borrowed', 'host', 'other', date '2999-01-01');
-- g9 several (ii): both due, chained Home -> host -> other
select pg_temp.mkg(9, 'borrowed', 'other'); select pg_temp.mkl(9, 1, 'on_duty', 'home', 'host', date '2020-01-01', false, '2020-01-01T00:00Z');
                                            select pg_temp.mkl(9, 2, 'borrowed', 'host', 'other', date '2020-01-01', false, '2020-01-02T00:00Z');
-- g10 the same chain with the creation order and the ids reversed (today's body gave a row-order dependent answer)
select pg_temp.mkg(10, 'borrowed', 'other'); select pg_temp.mkl(10, 2, 'on_duty', 'home', 'host', date '2020-01-01', false, '2020-01-02T00:00Z');
                                             select pg_temp.mkl(10, 1, 'borrowed', 'host', 'other', date '2020-01-01', false, '2020-01-01T00:00Z');
-- g11 two unrelated due loans / g12 three loans
select pg_temp.mkg(11, 'borrowed', 'host'); select pg_temp.mkl(11, 1, 'on_duty', 'home', 'host'); select pg_temp.mkl(11, 2, 'on_duty', 'other', 'host');
select pg_temp.mkg(12, 'borrowed', 'host'); select pg_temp.mkl(12, 1); select pg_temp.mkl(12, 2); select pg_temp.mkl(12, 3);
-- g13 (B9) the sole restorable loan whose home store has been terminated meanwhile -> stamped, guard NOT moved, not_moved
select pg_temp.mkg(13, 'borrowed', 'host'); select pg_temp.mkl(13, 1, 'on_duty', 'closed', 'host');
-- g14 a loan that is not due yet is left alone entirely
select pg_temp.mkg(14, 'borrowed', 'host'); select pg_temp.mkl(14, 1, 'on_duty', 'home', 'host', date '2999-01-01');
-- g15 home store NULL (no snapshot store): restorable, restored to no store, no helper conflict possible
select pg_temp.mkg(15, 'borrowed', 'host'); select pg_temp.mkl(15, 1, 'on_duty', null, 'host');
-- g16 the Assignment Order variant / g17 the leave variant of the chained case (both due)
select pg_temp.mkg(16, 'on_duty', 'other');          select pg_temp.mkl(16, 1, 'on_duty', 'home', 'host'); select pg_temp.mkl(16, 2, 'on_duty', 'host', 'other');
select pg_temp.mkg(17, 'on_vacation_leave', 'other'); select pg_temp.mkl(17, 1, 'on_duty', 'home', 'host'); select pg_temp.mkl(17, 2, 'on_duty', 'host', 'other');
-- g18: Home -> host already closed, host -> other (prior_status on_duty) is the sole open loan: restored to ITS exact snapshot (host)
select pg_temp.mkg(18, 'borrowed', 'other'); select pg_temp.mkl(18, 1, 'on_duty', 'home', 'host', date '2020-01-01', true); select pg_temp.mkl(18, 2, 'on_duty', 'host', 'other');

insert into t_pre select 'e' || n, pg_temp.emp(n) from generate_series(1, 18) n;
insert into t_pre select 'l' || n, (select jsonb_agg(to_jsonb(m) order by m.id) from public.guard_movement_reports m where m.guard_id = pg_temp.g(n))
  from generate_series(1, 18) n;
insert into t_run select 'run1', public.cron_return_due_borrowed();

select is((select v from t_run where k = 'run1'), 24, 'the call returns the number of loans stamped (g1..g13, g15..g18 due loans)');

-- plain return
select is(pg_temp.at(1), 'on_duty|home', 'plain: the guard is back at the loan''s prior store, on duty');
select is((select (returned_at is not null and returned_by is null)::text from public.guard_movement_reports where id = pg_temp.lid(1, 1)), 'true', 'plain: the loan is stamped, returned_by stays NULL');
select is((select count(*)::int from public.employees_status_audit a join public.guard_movement_reports l on l.id = pg_temp.lid(1, 1)
            where a.employee_id = pg_temp.g(1) and a.old_status = 'borrowed' and a.new_status = 'on_duty' and a.changed_by is null and a.changed_at = l.returned_at),
          1, 'plain: one borrowed -> on_duty audit row, changed_by NULL, changed_at = returned_at (the statistics treat it as the cron''s filed return)');
select is(pg_temp.notices(1), '-', 'plain: NO notice');

-- not restorable, sole loan
select is(pg_temp.emp(2), (select v from t_pre where k = 'e2'), 'prior_status borrowed: the employee row is byte-identical');
select ok(pg_temp.done(2), 'prior_status borrowed: the loan is stamped');
select is(pg_temp.notices(2), 'not_moved', 'prior_status borrowed: one not_moved notice');
select is(pg_temp.emp(3), (select v from t_pre where k = 'e3'), 'resigned guard: employee byte-identical');
select is(pg_temp.notices(3) || '|' || pg_temp.done(3)::text, 'not_moved|true', 'resigned guard: stamped + not_moved');
select is(pg_temp.emp(4), (select v from t_pre where k = 'e4'), 'guard on leave: employee byte-identical');
select is(pg_temp.notices(4) || '|' || pg_temp.done(4)::text, 'not_moved|true', 'guard on leave: stamped + not_moved');
select is(pg_temp.emp(5), (select v from t_pre where k = 'e5'), 'guard moved by an order (on duty elsewhere): employee byte-identical');
select is(pg_temp.notices(5) || '|' || pg_temp.done(5)::text, 'not_moved|true', 'guard moved by an order: stamped + not_moved');
select is(pg_temp.emp(6), (select v from t_pre where k = 'e6'), 'guard borrowed elsewhere: employee byte-identical');
select is(pg_temp.notices(6) || '|' || pg_temp.done(6)::text, 'not_moved|true', 'guard borrowed elsewhere: stamped + not_moved');
select is(pg_temp.emp(7), (select v from t_pre where k = 'e7'), 'NULL prior_status (not provable): employee byte-identical');
select is(pg_temp.notices(7) || '|' || pg_temp.done(7)::text, 'not_moved|true', 'NULL prior_status: stamped + not_moved');

-- several open loans
select is(pg_temp.emp(8), (select v from t_pre where k = 'e8'), 'several (i): the guard is untouched (today''s body restored home)');
select is(pg_temp.done(8, 1)::text || '|' || pg_temp.done(8, 2)::text, 'true|false', 'several (i): only the DUE loan is stamped, the newer open loan stays open');
select is(pg_temp.notices(8), 'several_loans', 'several (i): one several_loans notice');
select is(pg_temp.emp(9), (select v from t_pre where k = 'e9'), 'several (ii) chained: the guard is untouched');
select is(pg_temp.emp(10), (select v from t_pre where k = 'e10'), 'several (ii) chained, reversed ids and created_at: the guard is untouched too');
select is(pg_temp.done(9, 1)::text || pg_temp.done(9, 2)::text || pg_temp.done(10, 1)::text || pg_temp.done(10, 2)::text, 'truetruetruetrue', 'several (ii): both loans of both guards stamped');
select is(pg_temp.notices(9) || '|' || pg_temp.notices(10), 'several_loans|several_loans', 'several (ii): one notice each, identical in both insertion orders');
select is(pg_temp.emp(11), (select v from t_pre where k = 'e11'), 'unrelated loans: the guard is untouched');
select is(pg_temp.done(11, 1)::text || pg_temp.done(11, 2)::text || '|' || pg_temp.notices(11), 'truetrue|several_loans', 'unrelated loans: both stamped, ONE notice');
select is(pg_temp.emp(12), (select v from t_pre where k = 'e12'), 'three loans: the guard is untouched');
select is(pg_temp.notices(12), 'several_loans', 'three loans: ONE notice for the guard, not three');
select is((select (payload->>'loans_closed')::int from public.admin_notifications where type = 'deployment.loan_return_check' and resource_id = pg_temp.g(12)), 3, 'three loans: loans_closed = 3');
select is((select (payload->>'loans_closed')::int from public.admin_notifications where type = 'deployment.loan_return_check' and resource_id = pg_temp.g(8)), 1, 'several (i): loans_closed = 1 (only the due loan)');

-- B9: the closed home store
select is(pg_temp.emp(13), (select v from t_pre where k = 'e13'), 'B9 closed home store: the guard is NOT moved (employee byte-identical)');
select is((select (returned_at is not null and returned_by is null)::text from public.guard_movement_reports where id = pg_temp.lid(13, 1)), 'true', 'B9: the loan is stamped (returned_by NULL)');
select is(pg_temp.notices(13), 'not_moved', 'B9: one not_moved notice');
select is((select count(*)::int from public.employees_status_audit where employee_id = pg_temp.g(13)), 0, 'B9: no audit row (nobody moved)');

-- not due / null store / variants
select is(pg_temp.emp(14), (select v from t_pre where k = 'e14'), 'not due yet: the guard is untouched');
select is(pg_temp.done(14)::text || '|' || pg_temp.notices(14), 'false|-', 'not due yet: the loan stays open, no notice');
select is(pg_temp.at(15) || '|' || pg_temp.notices(15), 'on_duty|-|-', 'prior store NULL: restored to no store, no notice');
select is(pg_temp.emp(16), (select v from t_pre where k = 'e16'), 'Assignment Order between loans: the guard is untouched');
select is(pg_temp.done(16, 1)::text || pg_temp.done(16, 2)::text || '|' || pg_temp.notices(16), 'truetrue|several_loans', 'Assignment Order between loans: both stamped, several_loans');
select is(pg_temp.emp(17), (select v from t_pre where k = 'e17'), 'leave between loans: the guard is untouched');
select is(pg_temp.done(17, 1)::text || pg_temp.done(17, 2)::text || '|' || pg_temp.notices(17), 'truetrue|several_loans', 'leave between loans: both stamped, several_loans');
select is(pg_temp.at(18) || '|' || pg_temp.done(18, 2)::text || '|' || pg_temp.notices(18), 'on_duty|host|true|-', 'first loan already closed: the second restores to ITS snapshot (host), no notice');

-- the notice rows
select is((select count(*)::int from public.admin_notifications where type = 'deployment.loan_return_check' and resource_id in (select pg_temp.g(n) from generate_series(1, 18) n)),
          14, 'one notice per guard: guards 2-13, 16, 17 and nothing for g1, g14, g15, g18');
select is((select count(*)::int from (select resource_id from public.admin_notifications where type = 'deployment.loan_return_check' group by resource_id having count(*) > 1) d),
          0, 'never two notices for one guard in one run');
select is((select (select array_agg(k order by k) from jsonb_object_keys(n.payload) k)
             from public.admin_notifications n where n.type = 'deployment.loan_return_check' and n.resource_id = pg_temp.g(2)),
          array['guard_code', 'guard_id', 'loans_closed', 'reason'], 'payload keys are exactly guard_id, guard_code, reason, loans_closed');
select is((select n.payload->>'guard_code' from public.admin_notifications n where n.type = 'deployment.loan_return_check' and n.resource_id = pg_temp.g(2)), 'PGTAPCRB002',
          'payload carries the guard code (the href opens Borrowed Guards on it)');
select is((select row(n.priority, n.resource_type, n.status, n.detachment_id is null)::text
             from public.admin_notifications n where n.type = 'deployment.loan_return_check' and n.resource_id = pg_temp.g(2)),
          '(medium,employees,unread,t)', 'row shape: priority medium, resource_type employees, unread, no detachment');
select is((select count(distinct n.title || '|' || n.body)::int from public.admin_notifications n
            where n.type = 'deployment.loan_return_check' and n.payload->>'reason' = 'not_moved'), 1, 'constant title and body per reason (not_moved)');
select is((select count(distinct n.title || '|' || n.body)::int from public.admin_notifications n
            where n.type = 'deployment.loan_return_check' and n.payload->>'reason' = 'several_loans'), 1, 'constant title and body per reason (several_loans)');
select is((select count(*)::int from public.admin_notifications n
            where n.type = 'deployment.loan_return_check' and (n.title || n.body) ~* '(zelda|quixote|pgtapcrb)'), 0, 'no guard name or code in any title or body (h14)');

-- B9: the next run does nothing and repeats nothing (the loans are closed)
insert into t_run select 'run2', public.cron_return_due_borrowed();
select is((select v from t_run where k = 'run2'), 0, 'next run: nothing is due any more');
select is((select count(*)::int from public.admin_notifications where type = 'deployment.loan_return_check' and resource_id = pg_temp.g(13)), 1, 'next run: no repeat notice for the closed-store guard');

-- ===== 3. the two-run staggered case (Codex R1) ==============================================================================
-- Home -> host (due day 1), host -> other (filed while borrowed, prior_status borrowed, due day 2); the guard sits at "other".
select pg_temp.mkg(20, 'borrowed', 'other');
select pg_temp.mkl(20, 1, 'on_duty', 'home', 'host', date '2020-01-01', false, '2020-01-01T00:00Z');
select pg_temp.mkl(20, 2, 'borrowed', 'host', 'other', date '2999-01-01', false, '2020-01-02T00:00Z');
select pg_temp.mkg(21, 'borrowed', 'other');   -- the same chain for the manual variant
select pg_temp.mkl(21, 1, 'on_duty', 'home', 'host', date '2020-01-01', false, '2020-01-01T00:00Z');
select pg_temp.mkl(21, 2, 'borrowed', 'host', 'other', date '2999-01-01', false, '2020-01-02T00:00Z');
insert into t_pre select 'e20', pg_temp.emp(20);
insert into t_run select 'day1', public.cron_return_due_borrowed();
select is((select v from t_run where k = 'day1'), 2, 'day 1: the two older loans (g20 and g21) are stamped');
select is(pg_temp.done(20, 1)::text || pg_temp.done(20, 2)::text || '|' || pg_temp.at(20) || '|' || pg_temp.notices(20), 'truefalse|borrowed|other|several_loans',
          'day 1: Home->host stamped, the guard stays borrowed at "other", several_loans');
update public.guard_movement_reports set expected_return = date '2020-01-02' where id in (pg_temp.lid(20, 2));
insert into t_run select 'day2', public.cron_return_due_borrowed();
select is((select v from t_run where k = 'day2'), 1, 'day 2: the second loan is stamped');
select is(pg_temp.done(20, 2), true, 'day 2: the sole open loan (prior_status borrowed) is stamped');
select is(pg_temp.emp(20), (select v from t_pre where k = 'e20'), 'day 2: the guard is STILL at "other", byte-identical (never moved to a wrong place)');
select is(pg_temp.notices(20), 'not_moved,several_loans', 'day 2: a not_moved notice joins the day-1 several_loans notice (reasons sorted: now() is constant in one transaction)');
-- manual variant: the button on host -> other after day 1 only stamps
set local role authenticated;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1');
insert into t_run select 'manual', 0 where public.gm_return_borrowed(pg_temp.lid(21, 2)) ->> 'status' = 'stamped';
reset role;
select is((select count(*)::int from t_run where k = 'manual'), 1, 'manual variant: Return now on host -> other after day 1 answers stamped');
select is(pg_temp.at(21), 'borrowed|other', 'manual variant: the guard is untouched');

-- ===== 4. kill switch ========================================================================================================
update public.notification_registry set enabled = false where source = 'admin' and key = 'deployment.loan_return_check';
select pg_temp.mkg(22, 'resigned', 'host'); select pg_temp.mkl(22, 1);
select pg_temp.mkg(23, 'borrowed', 'host'); select pg_temp.mkl(23, 1);
insert into t_pre select 'e22', pg_temp.emp(22);
insert into t_run select 'kill', public.cron_return_due_borrowed();
select is((select v from t_run where k = 'kill'), 2, 'kill switch off: both loans are still processed');
select is(pg_temp.notices(22), '-', 'kill switch off: no notice is written');
select is(pg_temp.emp(22), (select v from t_pre where k = 'e22'), 'kill switch off: the not-restorable guard is left as-is (same handling)');
select is(pg_temp.at(23), 'on_duty|home', 'kill switch off: the restorable guard is still restored');
update public.notification_registry set enabled = true where source = 'admin' and key = 'deployment.loan_return_check';

-- ===== 5. per-guard atomicity (O25) ==========================================================================================
-- g30: a not_moved guard whose NOTICE insert raises; g31 plain; g32 not_moved; g33: a plain return whose LOAN stamp raises; g34 plain.
select pg_temp.mkg(30, 'resigned', 'host');  select pg_temp.mkl(30, 1);
select pg_temp.mkg(31, 'borrowed', 'host');  select pg_temp.mkl(31, 1);
select pg_temp.mkg(32, 'resigned', 'host');  select pg_temp.mkl(32, 1);
select pg_temp.mkg(33, 'borrowed', 'host');  select pg_temp.mkl(33, 1);
select pg_temp.mkg(34, 'borrowed', 'host');  select pg_temp.mkl(34, 1);
insert into t_pre select 'e30', pg_temp.emp(30);
insert into t_pre select 'e33', pg_temp.emp(33);
create function public.zz_pgtap_cron_notice_abort() returns trigger language plpgsql as $f$
begin
  IF new.resource_id = pg_temp.g(30) THEN RAISE EXCEPTION 'pgtap notice abort'; END IF;
  RETURN new;
END $f$;
create trigger zz_pgtap_cron_notice_abort before insert on public.admin_notifications
  for each row execute function public.zz_pgtap_cron_notice_abort();
create function public.zz_pgtap_cron_loan_abort() returns trigger language plpgsql as $f$
begin
  IF new.id = pg_temp.lid(33, 1) AND old.returned_at IS NULL AND new.returned_at IS NOT NULL THEN RAISE EXCEPTION 'pgtap loan abort'; END IF;
  RETURN new;
END $f$;
create trigger zz_pgtap_cron_loan_abort before update of returned_at on public.guard_movement_reports
  for each row execute function public.zz_pgtap_cron_loan_abort();
select lives_ok($$ insert into t_run select 'atomic', public.cron_return_due_borrowed() $$, 'a failing guard does not abort the call (a WARNING only)');
select is((select v from t_run where k = 'atomic'), 3, 'the return value counts only loans actually stamped (g31, g32, g34)');
select is(pg_temp.done(30)::text || '|' || pg_temp.notices(30) || '|' || (pg_temp.emp(30) = (select v from t_pre where k = 'e30'))::text, 'false|-|true',
          'notice insert fails: that guard''s stamp and notice are rolled back, the loan stays due');
select is(pg_temp.done(33)::text || '|' || (pg_temp.emp(33) = (select v from t_pre where k = 'e33'))::text || '|' ||
          (select count(*)::int from public.employees_status_audit where employee_id = pg_temp.g(33))::text, 'false|true|0',
          'loan stamp fails: the guard''s restore and its audit row are rolled back too');
select is(pg_temp.at(31) || '|' || pg_temp.done(31)::text, 'on_duty|home|true', 'the OTHER guards in the same call were still returned (g31)');
select is(pg_temp.done(32)::text || '|' || pg_temp.notices(32), 'true|not_moved', 'the OTHER guards in the same call were still stamped and noticed (g32)');
select is(pg_temp.at(34) || '|' || pg_temp.done(34)::text, 'on_duty|home|true', 'the OTHER guards in the same call were still returned (g34)');
drop trigger zz_pgtap_cron_notice_abort on public.admin_notifications;
drop trigger zz_pgtap_cron_loan_abort on public.guard_movement_reports;
insert into t_run select 'retry', public.cron_return_due_borrowed();
select is((select v from t_run where k = 'retry'), 2, 'the failed guards are retried by the next call (loans stayed due)');
select is(pg_temp.notices(30) || '|' || pg_temp.at(33), 'not_moved|on_duty|home', 'and then succeed (control: the earlier rollback came from the triggers)');

-- ===== 5b. the error report (#1923, 20261122120000) ===========================================================================
-- Per-guard isolation stays; a failing guard is now COUNTED, logged once, and ONE admin notice (deployment.loan_return_errors) is written
-- in its own sub-block. Guards 50-59 are the ones a test-local trigger makes fail: g50 with 23514, g51-g59 with 22012 (the first error's
-- SQLSTATE, by guard_id order, is the one kept).
select is((select row(enabled, channels, topic, severity, action_required, mandatory, route_via_registry)::text
             from public.notification_registry where source = 'admin' and key = 'deployment.loan_return_errors'),
          '(t,{in_app},System,high,t,f,f)', 'error-report registry row: enabled, in_app only, topic System, high, action required, mutable, not routed via registry');
select is((select audience from public.notification_registry where source = 'admin' and key = 'deployment.loan_return_errors'),
          '[{"t":"owner"},{"t":"department_manager_global"}]'::jsonb, 'error-report registry audience = owner + global department managers (the cron.health_alert audience)');
create function public.zz_pgtap_cron_err_abort() returns trigger language plpgsql as $f$
begin
  IF new.id IN (pg_temp.lid(50, 1)) AND old.returned_at IS NULL AND new.returned_at IS NOT NULL THEN
    RAISE EXCEPTION 'pgtap error-report abort' USING ERRCODE = '23514';
  ELSIF new.guard_id BETWEEN pg_temp.g(51) AND pg_temp.g(59) AND old.returned_at IS NULL AND new.returned_at IS NOT NULL THEN
    RAISE EXCEPTION 'pgtap error-report abort' USING ERRCODE = '22012';
  END IF;
  RETURN new;
END $f$;
create trigger zz_pgtap_cron_err_abort before update of returned_at on public.guard_movement_reports
  for each row execute function public.zz_pgtap_cron_err_abort();
delete from public.admin_notifications where type = 'deployment.loan_return_errors';

-- arm A: one guard (g50) fails; g60 (plain return) and g61 (not_moved) are outside the trigger's range and must still be processed
select pg_temp.mkg(50, 'borrowed', 'host');  select pg_temp.mkl(50, 1);
select pg_temp.mkg(60, 'borrowed', 'host');  select pg_temp.mkl(60, 1);
select pg_temp.mkg(61, 'resigned', 'host');  select pg_temp.mkl(61, 1);
insert into t_pre select 'e50', pg_temp.emp(50);
select lives_ok($$ insert into t_run select 'err1', public.cron_return_due_borrowed() $$, 'error report, one failing guard: the call still returns normally');
select is((select v from t_run where k = 'err1'), 2, 'one failing guard: the returns of the other guards are committed and counted (g60, g61)');
select is(pg_temp.done(50)::text || '|' || (pg_temp.emp(50) = (select v from t_pre where k = 'e50'))::text, 'false|true', 'one failing guard: its loan stays due and the guard is untouched (isolation kept, O25)');
select is(pg_temp.at(60) || '|' || pg_temp.done(60)::text || '|' || pg_temp.notices(61), 'on_duty|home|true|not_moved', 'one failing guard: the other guards were returned / stamped and noticed as before');
select is((select count(*)::int from public.admin_notifications where type = 'deployment.loan_return_errors'), 1, 'one failing guard: EXACTLY ONE error notice');
select is((select row(n.payload->>'errors', n.payload->>'returned', n.payload->>'skipped', n.payload->>'first_sqlstate')::text
             from public.admin_notifications n where n.type = 'deployment.loan_return_errors'),
          '(1,2,0,23514)', 'one failing guard: payload = errors 1, returned 2, skipped 0, first SQLSTATE 23514');
select is((select row(n.priority, n.resource_type, n.status, n.resource_id is null, n.detachment_id is null)::text
             from public.admin_notifications n where n.type = 'deployment.loan_return_errors'),
          '(high,cron,unread,t,t)', 'error notice row shape: high, resource_type cron (links to Cron Health), unread, no resource id, no detachment');
select is((select (select array_agg(k order by k) from jsonb_object_keys(n.payload) k) from public.admin_notifications n where n.type = 'deployment.loan_return_errors'),
          array['errors', 'first_sqlstate', 'returned', 'skipped'], 'error notice payload keys are exactly errors, returned, skipped, first_sqlstate');
select is((select count(*)::int from public.admin_notifications n where n.type = 'deployment.loan_return_errors' and (n.title || n.body) ~* '(zelda|quixote|pgtapcrb|pgtap)'),
          0, 'error notice text is constant: no guard name, code or error message (h14)');

-- arm B: a systematic failure (g50 again, g51, g52 fail too, g62 is fine): ONE notice for the whole run, the FIRST error's SQLSTATE (g50 sorts first)
delete from public.admin_notifications where type = 'deployment.loan_return_errors';
select pg_temp.mkg(51, 'borrowed', 'host');  select pg_temp.mkl(51, 1);
select pg_temp.mkg(52, 'borrowed', 'host');  select pg_temp.mkl(52, 1);
select pg_temp.mkg(62, 'borrowed', 'host');  select pg_temp.mkl(62, 1);
select lives_ok($$ insert into t_run select 'err2', public.cron_return_due_borrowed() $$, 'systematic failure: the call still returns normally');
select is((select v from t_run where k = 'err2'), 1, 'systematic failure: only the guard that can be processed is returned (g62)');
select is((select count(*)::int from public.admin_notifications where type = 'deployment.loan_return_errors'), 1, 'systematic failure: ONE error notice for three failed guards, not one per guard');
select is((select row(n.payload->>'errors', n.payload->>'returned', n.payload->>'first_sqlstate')::text
             from public.admin_notifications n where n.type = 'deployment.loan_return_errors'),
          '(3,1,23514)', 'systematic failure: errors 3, returned 1, and the SQLSTATE of the FIRST error (23514 of g50, not the 22012 of the later ones)');

-- arm C: the registry kill switch off writes no error notice, the returns are committed all the same
delete from public.admin_notifications where type = 'deployment.loan_return_errors';
update public.notification_registry set enabled = false where source = 'admin' and key = 'deployment.loan_return_errors';
select pg_temp.mkg(63, 'borrowed', 'host');  select pg_temp.mkl(63, 1);
select lives_ok($$ insert into t_run select 'err3', public.cron_return_due_borrowed() $$, 'kill switch off with failing guards: the call returns normally');
select is(pg_temp.at(63) || '|' || (select count(*)::int from public.admin_notifications where type = 'deployment.loan_return_errors')::text, 'on_duty|home|0', 'kill switch off: the guard is returned and NO error notice is written');
update public.notification_registry set enabled = true where source = 'admin' and key = 'deployment.loan_return_errors';

-- arm D: the error notice ITSELF cannot be written -> a WARNING only, the successful returns stay committed (never a RAISE at the end)
create function public.zz_pgtap_cron_errnotice_abort() returns trigger language plpgsql as $f$
begin
  IF new.type = 'deployment.loan_return_errors' THEN RAISE EXCEPTION 'pgtap error notice abort'; END IF;
  RETURN new;
END $f$;
create trigger zz_pgtap_cron_errnotice_abort before insert on public.admin_notifications
  for each row execute function public.zz_pgtap_cron_errnotice_abort();
select pg_temp.mkg(64, 'borrowed', 'host');  select pg_temp.mkl(64, 1);
select lives_ok($$ insert into t_run select 'err4', public.cron_return_due_borrowed() $$, 'error notice insert fails: the call does NOT raise');
select is((select v from t_run where k = 'err4'), 1, 'error notice insert fails: the return value still counts the successful return (g64)');
select is(pg_temp.at(64) || '|' || pg_temp.done(64)::text || '|' || (select count(*)::int from public.admin_notifications where type = 'deployment.loan_return_errors')::text,
          'on_duty|home|true|0', 'error notice insert fails: the successful return is still committed, and there is no error notice');
drop trigger zz_pgtap_cron_errnotice_abort on public.admin_notifications;

-- control: nothing fails -> no error notice. (Remove the failure trigger; the three still-due loans of g50-g52 are now processed.)
drop trigger zz_pgtap_cron_err_abort on public.guard_movement_reports;
delete from public.admin_notifications where type = 'deployment.loan_return_errors';
select pg_temp.mkg(65, 'borrowed', 'host');  select pg_temp.mkl(65, 1);
insert into t_run select 'errctl', public.cron_return_due_borrowed();
select is((select v from t_run where k = 'errctl'), 4, 'no-error control: g50, g51, g52 (retried) and g65 are all stamped');
select is((select count(*)::int from public.admin_notifications where type = 'deployment.loan_return_errors'), 0, 'no-error control: NO error notice');
select is((select count(*)::int from public.guard_movement_reports m
            where m.guard_id in (select pg_temp.g(n) from generate_series(50, 65) n) and m.returned_at is null), 0, 'nothing of this section is left open');

-- ===== 6. the closed-store helper is asked for a restorable sole loan only (B9) ===============================================
create temp table helper_calls(cur_status text, cur_det uuid, new_status text, new_det uuid);
grant all on helper_calls to public;
create or replace function public.gm_closed_store_conflict(p_cur_status text, p_cur_det uuid, p_new_status text, p_new_det uuid, p_lock boolean default true)
returns jsonb language plpgsql as $f$
begin
  insert into pg_temp.helper_calls values (p_cur_status, p_cur_det, p_new_status, p_new_det);
  return null;
end $f$;
-- restorable sole loan: asked exactly once, with the employee's state and the target
select pg_temp.mkg(40, 'borrowed', 'host'); select pg_temp.mkl(40, 1);
-- not restorable (prior_status borrowed, resigned, several loans, NULL snapshot): never asked, even when the target store is the closed one
select pg_temp.mkg(41, 'borrowed', 'host');  select pg_temp.mkl(41, 1, 'borrowed', 'closed', 'host');
select pg_temp.mkg(42, 'resigned', 'host');  select pg_temp.mkl(42, 1, 'on_duty', 'closed', 'host');
select pg_temp.mkg(43, 'borrowed', 'host');  select pg_temp.mkl(43, 1, 'on_duty', 'closed', 'host'); select pg_temp.mkl(43, 2, 'on_duty', 'closed', 'host');
select pg_temp.mkg(44, 'borrowed', 'host');  select pg_temp.mkl(44, 1, null, 'closed', 'host');
insert into t_run select 'helper', public.cron_return_due_borrowed();
select is((select v from t_run where k = 'helper'), 6, 'helper arm: six loans stamped');
select is((select count(*)::int from helper_calls), 1, 'the closed-store helper is called exactly once: for the restorable sole loan only');
select is((select row(cur_status, cur_det, new_status, new_det)::text from helper_calls),
          row('borrowed', pg_temp.sid('host'), 'on_duty', pg_temp.sid('home'))::text, 'and with (cur status, cur store, on_duty, the loan''s prior store)');
select is(pg_temp.at(40) || '|' || pg_temp.at(41) || '|' || pg_temp.at(42), 'on_duty|home|borrowed|host|resigned|host', 'the stamp-only guards were not moved');

select * from finish();
rollback;
