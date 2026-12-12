-- Proof that the roster import FILES the returns to duty it applies
-- (supabase/migrations/20261105120100_reseed_files_returns.sql;
--  docs/brainstorms/2026-11-05-stats-import-files-returns-pr3-plan.md D1, [C6], [F1], [F7]). Run by `supabase test db`.
--   1. _reseed_employees_run, dry run: returns_would_file / returns_skipped_no_detachment from _return_targets, samples.returns
--      (bounded), nothing written, the setting untouched.
--   2. apply: one acknowledged movement per return (every column), assignment_order vs on_duty_borrowed, the post-apply detachment,
--      borrowed_to_detachment_id, the status_audit_id link; a guard with no detachment is skipped and counted; non-returns
--      (on_duty -> borrowed, out -> out, a new employee, an unmatched guard, a person's flip, an old flip) file nothing;
--      a pending AND a cancelled assignment order on the same date do not block filing; the out-movements are unchanged.
--   3. a re-run files nothing (in the same transaction and, aged, as a later transaction would see it).
--   4. [F1] a guard on two sheet rows (on_duty + an out status) in one chunk does not raise and files a return only when the flip happened;
--      a guard on two qualifying rows keeps one target; a guard the sheet takes out and back in one chunk files its return with the
--      pre-apply detachment of its movement target.
--   5. [C6] two leave/return cycles of one guard, two chunks, one day: two returns.
--   6. ACL and both SET clauses unchanged.
--   8. (20270117110500) a status changed in the app AFTER the sheet's export day stays (status, end date, detachment; no movement, no return);
--      on the export day, before it, or written by the import itself it does not; the report lists the kept guards.
--   7. (20261108120100, PR 4) the import STAMPS AFTER THE LOCK: every flip, out-movement and return of a chunk carries one stamp v_flip_at taken
--      after the employees UPDATEs (> the transaction's now(), identical on audit.changed_at, movement.created_at and reviewed_at), a writer
--      that "committed first" (stamped clock_timestamp() before the call) is always stamped EARLIER than the chunk, two returns of one guard in
--      one chunk share it, and the NOT EXISTS link guard of the return loop still holds.
-- Synthetic fixtures only (deterministic uuids, pgtap guard codes 99003xx); everything rolls back. The function creates ON COMMIT DROP
-- temp tables, so each call in this single transaction is followed by dropping them. Every chunk now has its OWN stamp (clock_timestamp()
-- after the locks, not now()): each apply call's stamp is captured in t_stamps. To look like separate chunk transactions, pg_temp.age()
-- shifts a finished chunk's stamps (audit rows, movements, provenance) back in time; it takes the captured stamp and returns the number of
-- rows it moved, which every caller asserts is > 0 (a helper keyed on now() silently matched 0 rows once the stamp changed).
begin;
create extension if not exists pgtap with schema extensions;
select plan(213);

-- an open synthetic import run for the apply calls below: an apply is tracked and dated (export day = the run's day)
create temp table t_apply_run (id bigint, d date);
with r as (insert into public.roster_import_runs (run_day, started_at) values ((now() at time zone 'Asia/Manila')::date, now()) returning run_id, run_day)
  insert into t_apply_run select run_id, run_day from r;

-- ---- fixtures ------------------------------------------------------------------------------------------------------
create temp table t_run as select (now() at time zone 'Asia/Manila')::date as d;

insert into auth.users (id, email, aud, role) values
  ('d3d3d3d3-0000-4000-8000-0000000000a1', 'pgtap-rfr-person@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.clients (id, name) values ('d3d3d3d3-0000-4000-8000-0000000000c1', 'pgtap-rfr client');
insert into public.detachments (id, name, area, city, client_id, start_date, status, reliever_ratio) values
  ('d3d3d3d3-0000-4000-8000-0000000000b1', 'pgtap-rfr detachment 1', 'NCR', 'Pgtap City', 'd3d3d3d3-0000-4000-8000-0000000000c1', '2025-01-01', 'operational', '4:1'),
  ('d3d3d3d3-0000-4000-8000-0000000000b2', 'pgtap-rfr detachment 2', 'NCR', 'Pgtap City', 'd3d3d3d3-0000-4000-8000-0000000000c1', '2025-01-01', 'operational', '4:1');

create function pg_temp.b1() returns uuid language sql as $f$ select 'd3d3d3d3-0000-4000-8000-0000000000b1'::uuid $f$;
create function pg_temp.b2() returns uuid language sql as $f$ select 'd3d3d3d3-0000-4000-8000-0000000000b2'::uuid $f$;
create function pg_temp.person() returns uuid language sql as $f$ select 'd3d3d3d3-0000-4000-8000-0000000000a1'::uuid $f$;

-- guards 1-19 and 30-43. fx: the status and detachment each starts with (guard 12 is NOT in employees: the import inserts it)
create temp table t_g (n int primary key, id uuid, code text);
insert into t_g
  select n, format('d3d3d3d3-0000-4000-8000-%s', lpad(n::text, 12, '0'))::uuid, '99003' || lpad(n::text, 2, '0')
    from (select generate_series(1, 20) n union all select generate_series(30, 43)) s;
create function pg_temp.gid(p_n int) returns uuid language sql as $f$ select id from t_g where n = p_n $f$;

create temp table t_fx (n int primary key, status text, det uuid);
insert into t_fx values
  (1, 'on_sick_leave', pg_temp.b1()),          (2, 'awol_confirmed', pg_temp.b1()),      (3, 'suspended', pg_temp.b1()),
  (4, 'on_vacation_leave', null),               (5, 'on_maternity_leave', pg_temp.b1()),  (6, 'on_duty', pg_temp.b1()),
  (7, 'on_sick_leave', pg_temp.b1()),          (8, 'on_duty', pg_temp.b1()),              (9, 'on_sick_leave', pg_temp.b1()),
  (10, 'on_duty', pg_temp.b1()),               (11, 'on_duty', pg_temp.b1()),             (13, 'on_sick_leave', pg_temp.b1()),
  (14, 'on_sick_leave', pg_temp.b1()),         (15, 'on_sick_leave', pg_temp.b1()),       (16, 'on_sick_leave', pg_temp.b1()),
  (17, 'on_duty', pg_temp.b1()),               (18, 'on_sick_leave', pg_temp.b1()),       (19, 'on_sick_leave', pg_temp.b1()),       (20, 'on_sick_leave', pg_temp.b1());
insert into t_fx select n, 'on_sick_leave', pg_temp.b1() from generate_series(30, 43) n;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, guard_code, start_date)
  select g.id, 'guard', x.status, x.det, 'pgtap', 'rfr' || g.n, g.code, (select d from t_run) - 400
    from t_g g join t_fx x on x.n = g.n;

-- one sheet row: by guard code, or by name only (p_by_name). Empty detachment = the sheet gives none.
create function pg_temp.sr(p_n int, p_status text, p_det uuid default null, p_by_name boolean default false) returns jsonb language sql as $f$
  select jsonb_strip_nulls(jsonb_build_object(
    'guard_code', case when p_by_name then null else (select code from t_g where n = p_n) end,
    'name', case when p_by_name then format('rfr%s, pgtap', p_n) end,
    'status', p_status, 'detachment_id', p_det))
$f$;

-- every apply call's stamp (v_flip_at): captured right after the call, from the audit rows of the chunk's guards (stamps are > now())
create temp table t_stamps (k text primary key, at timestamptz);
create function pg_temp.chunk_stamp(p_ns int[]) returns timestamptz language sql as $f$
  select max(changed_at) from public.employees_status_audit
   where changed_by is null and changed_at > now() and employee_id in (select id from t_g where n = any(p_ns))
$f$;

-- moves a finished chunk's stamps back, so the next chunk looks like a later transaction. Keyed on the CAPTURED stamp (the old helper keyed on
-- now() and matched 0 rows once the import stopped using it); returns the number of rows moved so the caller can assert it is > 0.
create function pg_temp.age(p_ns int[], p_minutes int, p_stamp timestamptz) returns int language plpgsql as $f$
declare n1 int; n2 int;
begin
  update public.employees_status_audit set changed_at = changed_at - make_interval(mins => p_minutes)
   where changed_at = p_stamp and employee_id in (select id from t_g where n = any(p_ns));
  get diagnostics n1 = row_count;
  update public.guard_movement_reports set created_at = created_at - make_interval(mins => p_minutes), reviewed_at = reviewed_at - make_interval(mins => p_minutes)
   where created_at = p_stamp and guard_id in (select id from t_g where n = any(p_ns));
  get diagnostics n2 = row_count;
  update public.roster_import_movements p set created_at = m.created_at
    from public.guard_movement_reports m where m.id = p.movement_id and m.guard_id in (select id from t_g where n = any(p_ns));
  return n1 + n2;
end
$f$;

-- the audit row of a guard's flip, newest first among the import's (no actor)
create function pg_temp.flip(p_n int, p_old text, p_new text) returns bigint language sql as $f$
  select a.id from public.employees_status_audit a
   where a.employee_id = pg_temp.gid(p_n) and a.old_status = p_old and a.new_status = p_new and a.changed_by is null
   order by a.id desc limit 1
$f$;

-- guard 9: flipped back to duty earlier in this transaction by something that is NOT in the chunk (no actor, changed_at = now())
update public.employees set status = 'on_duty' where id = pg_temp.gid(9);
-- guard 10: flipped by a PERSON in this transaction (changed_by set); the sheet agrees with the guard's status (on_duty)
insert into public.employees_status_audit (employee_id, old_status, new_status, changed_by, changed_at)
  values (pg_temp.gid(10), 'on_sick_leave', 'on_duty', pg_temp.person(), now());
-- guard 11: an OLD import-shaped flip from a past transaction (three days ago)
insert into public.employees_status_audit (employee_id, old_status, new_status, changed_by, changed_at)
  values (pg_temp.gid(11), 'on_sick_leave', 'on_duty', null, now() - interval '3 days');
-- guard 18: a pending AND a cancelled assignment order on the run date (a same-day duplicate check would have refused the return)
insert into public.guard_movement_reports (guard_id, movement_type, detachment_id, effective_date, submitted_by, review_status) values
  (pg_temp.gid(18), 'assignment_order', pg_temp.b1(), (select d from t_run), pg_temp.person(), 'pending'),
  (pg_temp.gid(18), 'assignment_order', pg_temp.b1(), (select d from t_run), pg_temp.person(), 'cancelled');

create temp table t_res (k text primary key, r jsonb);
create temp table t_pre as
  select (select count(*) from public.employees_status_audit where employee_id in (select id from t_g)) as audits,
         (select count(*) from public.guard_movement_reports where guard_id in (select id from t_g)) as movements;

-- the filed returns, with the provenance link
create temp view v_ret as
  select g.n, m.id, m.movement_type, m.detachment_id, m.borrowed_to_detachment_id, m.effective_date, m.submitted_by, m.reviewer_id,
         m.review_status, m.reviewed_at, m.applied_to_status, m.prior_status, m.prior_detachment_id, m.notes, m.created_at, p.status_audit_id
    from public.guard_movement_reports m
    join t_g g on g.id = m.guard_id
    left join public.roster_import_movements p on p.movement_id = m.id
   where m.notes like 'Auto-filed by roster reseed%' and m.movement_type in ('assignment_order', 'on_duty_borrowed');
-- the import's movements of every type
create temp view v_mv as
  select g.n, m.id, m.movement_type, m.detachment_id, m.effective_date, m.review_status, m.applied_to_status, m.prior_status, m.prior_detachment_id, m.notes, p.status_audit_id
    from public.guard_movement_reports m
    join t_g g on g.id = m.guard_id
    left join public.roster_import_movements p on p.movement_id = m.id
   where m.notes like 'Auto-filed by roster reseed%';

select is((select count(*)::int from t_g g join public.employees e on e.id = g.id), 33, 'fixture: 33 guards exist (guard 12 is the import''s own insert)');

-- ---- 0. a bulk dry run: samples are bounded -------------------------------------------------------------------------
create temp table t_p0 as select (select jsonb_agg(pg_temp.sr(n, 'on_duty')) from generate_series(30, 43) n) as p;
insert into t_res select 'dry0', public._reseed_employees_run((select p from t_p0), false);
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
select is((select (r->'movements'->>'returns_would_file')::int from t_res where k = 'dry0'), 14, 'bulk dry run: returns_would_file counts all 14 returns');
select is((select jsonb_array_length(r->'samples'->'returns') from t_res where k = 'dry0'), 12, 'bulk dry run: samples.returns is bounded to 12');

-- ---- 1. dry run of the main chunk ----------------------------------------------------------------------------------
-- 1 sick->on_duty (det B1)                  2 awol_confirmed->borrowed (det B2)          3 suspended->on_duty (det B2: a transfer on return)
-- 4 vacation->on_duty, NO detachment at all 5 maternity->on_duty, sheet gives none (guard keeps B1)
-- 6 on_duty->borrowed (NOT a return)        7 sick->awol_unverified (out->out)           8 on_duty->sick (an out-movement)
-- 9 not in the sheet                        10 on_duty->on_duty (a person's flip exists) 11 on_duty->on_duty (an old flip exists)
-- 12 new employee, on_duty                  13 sick->on_duty, matched by NAME            18 sick->on_duty (pending + cancelled AO exist)
create temp table t_p1 as
  select jsonb_build_array(
    pg_temp.sr(1, 'on_duty', pg_temp.b1()),
    pg_temp.sr(2, 'borrowed', pg_temp.b2()),
    pg_temp.sr(3, 'on_duty', pg_temp.b2()),
    pg_temp.sr(4, 'on_duty'),
    pg_temp.sr(5, 'on_duty'),
    pg_temp.sr(6, 'borrowed', pg_temp.b2()),
    pg_temp.sr(7, 'awol_unverified'),
    pg_temp.sr(8, 'on_sick_leave'),
    pg_temp.sr(10, 'on_duty'),
    pg_temp.sr(11, 'on_duty'),
    jsonb_build_object('guard_code', '9900312', 'name', 'rfr12, pgtap', 'status', 'on_duty', 'detachment_id', pg_temp.b1()),
    pg_temp.sr(13, 'on_duty', null, true),
    pg_temp.sr(18, 'on_duty')
  ) as p;

insert into t_res select 'dry1', public._reseed_employees_run((select p from t_p1), false);
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
select is((select (r->'movements'->>'returns_would_file')::int from t_res where k = 'dry1'), 6, 'dry run: returns_would_file counts the six returns that have a detachment (guards 1, 2, 3, 5, 13, 18)');
select is((select (r->'movements'->>'returns_skipped_no_detachment')::int from t_res where k = 'dry1'), 1, 'dry run: returns_skipped_no_detachment counts guard 4 (no detachment anywhere)');
select is((select (r->'movements'->>'returns_filed')::int from t_res where k = 'dry1'), 0, 'dry run: returns_filed is 0');
select is((select jsonb_array_length(r->'samples'->'returns') from t_res where k = 'dry1'), 7, 'dry run: samples.returns lists all 7 targets');
select is((select x from t_res, jsonb_array_elements(r->'samples'->'returns') x where k = 'dry1' and x->>'guard_code' = '9900302'),
  jsonb_build_object('guard_code', '9900302', 'name', 'rfr2, pgtap', 'type', 'on_duty_borrowed', 'from', 'awol_confirmed', 'to', 'borrowed', 'filed', true),
  'dry run: the borrowed return sample names its movement type, from, to and that it would be filed');
select is((select (x->>'filed')::boolean from t_res, jsonb_array_elements(r->'samples'->'returns') x where k = 'dry1' and x->>'guard_code' = '9900304'), false,
  'dry run: the no-detachment return sample is marked not filed');
select is((select (r->'movements'->>'would_file')::int from t_res where k = 'dry1'), 2, 'dry run: the out-movement would_file is unchanged (guards 7 and 8 only)');
select is((select count(*)::int from public.guard_movement_reports where guard_id in (select id from t_g)), (select movements::int from t_pre), 'dry run: no movement was written');
select is((select count(*)::int from public.employees_status_audit where employee_id in (select id from t_g)), (select audits::int from t_pre), 'dry run: no status was changed');
select is(coalesce(current_setting('eaglewatch.return_audit_id', true), ''), '', 'dry run: the return_audit_id setting is untouched');

-- ---- 2. apply -------------------------------------------------------------------------------------------------------
insert into t_res select 'apply1', public._reseed_employees_run((select p from t_p1), true, (select d from t_apply_run), (select id from t_apply_run));
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
insert into t_stamps select 'apply1', pg_temp.chunk_stamp(array[1,2,3,4,5,6,7,8,13,18]);
select is((select (r->'movements'->>'returns_filed')::int from t_res where k = 'apply1'), 6, 'apply: returns_filed matches the dry run returns_would_file');
select is((select (r->'movements'->>'returns_would_file')::int from t_res where k = 'apply1'), 6, 'apply: returns_would_file keeps the prospective count');
select is((select (r->'movements'->>'returns_skipped_no_detachment')::int from t_res where k = 'apply1'), 1, 'apply: returns_skipped_no_detachment counts the flip left unfiled (guard 4)');
select is((select (r->'movements'->>'filed')::int from t_res where k = 'apply1'), 2, 'apply: the out-movements filed are unchanged (guards 7 and 8)');
select is(coalesce(current_setting('eaglewatch.return_audit_id', true), ''), '', 'apply: the return_audit_id setting is cleared after the loop');
select is((select count(*)::int from v_ret where review_status = 'acknowledged' and submitted_by = '00000000-0000-0000-0000-0000000005a5'), 6, 'apply: six acknowledged system returns exist');
select is((select count(*)::int from v_ret where status_audit_id is not null), 6, 'apply: all six are linked to their status audit row');
select is((select count(*)::int from v_ret r where r.n not in (1, 2, 3, 5, 13, 18)), 0, 'apply: returns exist for exactly the guards 1, 2, 3, 5, 13, 18');

-- guard 1: on_duty return, every column
select is((select movement_type from v_ret where n = 1), 'assignment_order', 'guard 1: movement_type assignment_order');
select is((select detachment_id from v_ret where n = 1), pg_temp.b1(), 'guard 1: detachment_id is the guard''s detachment');
select is((select borrowed_to_detachment_id from v_ret where n = 1), null::uuid, 'guard 1: no borrowed_to_detachment_id on an assignment order');
select is((select effective_date from v_ret where n = 1), (select d from t_run), 'guard 1: effective_date is the run date');
select is((select submitted_by from v_ret where n = 1), '00000000-0000-0000-0000-0000000005a5'::uuid, 'guard 1: submitted_by is the system actor');
select is((select reviewer_id from v_ret where n = 1), '00000000-0000-0000-0000-0000000005a5'::uuid, 'guard 1: reviewer_id is the system actor');
select is((select review_status from v_ret where n = 1), 'acknowledged', 'guard 1: review_status acknowledged');
select is((select reviewed_at from v_ret where n = 1), (select at from t_stamps where k = 'apply1'), 'guard 1: reviewed_at is the chunk stamp (taken after the locks), not now()');
select cmp_ok((select at from t_stamps where k = 'apply1'), '>', now(), 'guard 1: the chunk stamp is later than the transaction start');
select is((select created_at from v_ret where n = 1), (select at from t_stamps where k = 'apply1'), 'guard 1: created_at is the chunk stamp too');
select is((select changed_at from public.employees_status_audit where id = pg_temp.flip(1, 'on_sick_leave', 'on_duty')), (select at from t_stamps where k = 'apply1'), 'guard 1: the status flip''s changed_at is the chunk stamp (the recorder checks changed_at = created_at)');
select is((select applied_to_status from v_ret where n = 1), true, 'guard 1: applied_to_status true');
select is((select prior_status from v_ret where n = 1), 'on_sick_leave', 'guard 1: prior_status is the status the guard left');
select is((select prior_detachment_id from v_ret where n = 1), pg_temp.b1(), 'guard 1: prior_detachment_id is the pre-apply detachment');
select is((select notes from v_ret where n = 1),
  'Auto-filed by roster reseed — sheet moved status on_sick_leave → on_duty; sheet carries no dates, effective date = reseed run date',
  'guard 1: the notes use the out-movement style and prefix');
select is((select status_audit_id from v_ret where n = 1), pg_temp.flip(1, 'on_sick_leave', 'on_duty'), 'guard 1: the link names the guard''s own status flip');
select is((select status from public.employees where id = pg_temp.gid(1)), 'on_duty', 'guard 1: the status itself was applied');

-- guard 2: borrowed return on the sheet's detachment
select is((select movement_type from v_ret where n = 2), 'on_duty_borrowed', 'guard 2: movement_type on_duty_borrowed when the guard ends borrowed');
select is((select detachment_id from v_ret where n = 2), pg_temp.b2(), 'guard 2: detachment_id is the post-apply detachment (the sheet''s)');
select is((select borrowed_to_detachment_id from v_ret where n = 2), pg_temp.b2(), 'guard 2: borrowed_to_detachment_id is that detachment too');
select is((select prior_detachment_id from v_ret where n = 2), pg_temp.b1(), 'guard 2: prior_detachment_id is the pre-apply detachment, not the new one');
select is((select prior_status from v_ret where n = 2), 'awol_confirmed', 'guard 2: prior_status awol_confirmed');
select is((select notes from v_ret where n = 2),
  'Auto-filed by roster reseed — sheet moved status awol_confirmed → borrowed; sheet carries no dates, effective date = reseed run date',
  'guard 2: the notes name the borrowed status');
select is((select status_audit_id from v_ret where n = 2), pg_temp.flip(2, 'awol_confirmed', 'borrowed'), 'guard 2: the link names the awol_confirmed -> borrowed flip');

-- guard 3: the sheet transfers the guard on return: the movement sits at the NEW detachment, prior at the old one
select is((select detachment_id from v_ret where n = 3), pg_temp.b2(), 'guard 3: detachment_id is where the guard ends up');
select is((select prior_detachment_id from v_ret where n = 3), pg_temp.b1(), 'guard 3: prior_detachment_id is where the guard was');
select is((select borrowed_to_detachment_id from v_ret where n = 3), null::uuid, 'guard 3: an on_duty return has no borrowed_to_detachment_id');
select is((select detachment_id from public.employees where id = pg_temp.gid(3)), pg_temp.b2(), 'guard 3: the transfer itself was applied');

-- guard 4: no detachment at all: the flip is applied, nothing is filed, it is counted
select is((select status from public.employees where id = pg_temp.gid(4)), 'on_duty', 'guard 4: the status was applied');
select is((select count(*)::int from v_mv where n = 4), 0, 'guard 4: no movement is filed for a guard with no detachment');
select ok(exists (select 1 from public.employees_status_audit where employee_id = pg_temp.gid(4) and old_status = 'on_vacation_leave' and new_status = 'on_duty'),
  'guard 4: the flip exists in the status audit (the statistics keep inferring it)');

-- guard 5: the sheet row has no detachment, the guard has one: filed on the guard's own
select is((select detachment_id from v_ret where n = 5), pg_temp.b1(), 'guard 5: a sheet row without a detachment does not demote the return: it is filed on the guard''s own detachment');
select is((select prior_detachment_id from v_ret where n = 5), pg_temp.b1(), 'guard 5: prior_detachment_id is the same detachment');

-- guard 13: matched by name
select is((select movement_type from v_ret where n = 13), 'assignment_order', 'guard 13: a name-matched return is filed too');
select is((select status_audit_id from v_ret where n = 13), pg_temp.flip(13, 'on_sick_leave', 'on_duty'), 'guard 13: and linked to its flip');

-- guard 18: a pending AND a cancelled assignment order on the same date do not block the filing
select is((select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.gid(18) and movement_type = 'assignment_order' and effective_date = (select d from t_run)), 3,
  'guard 18: the pending and the cancelled assignment order are still there next to the filed return');
select is((select count(*)::int from v_ret where n = 18 and review_status = 'acknowledged' and status_audit_id is not null), 1, 'guard 18: the return was filed anyway');
select is((select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.gid(18) and review_status = 'cancelled'), 1, 'guard 18: the cancelled order is untouched');
select is((select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.gid(18) and review_status = 'pending'), 1, 'guard 18: the pending order is untouched');

-- not returns: nothing filed
select is((select count(*)::int from v_mv where n = 6), 0, 'guard 6: on_duty -> borrowed is not a return: no movement at all');
select ok(exists (select 1 from public.employees_status_audit where employee_id = pg_temp.gid(6) and old_status = 'on_duty' and new_status = 'borrowed' and changed_by is null and changed_at = (select at from t_stamps where k = 'apply1')),
  'guard 6: fixture: the on_duty -> borrowed flip is in the audit at the chunk stamp');
select is((select count(*)::int from v_ret where n = 7), 0, 'guard 7: an out -> out move files no return');
select ok(exists (select 1 from public.employees_status_audit where employee_id = pg_temp.gid(7) and old_status = 'on_sick_leave' and new_status = 'awol_unverified' and changed_by is null and changed_at = (select at from t_stamps where k = 'apply1')),
  'guard 7: fixture: the out -> out flip is in the audit at the chunk stamp');
select is((select count(*)::int from v_mv where n = 9), 0, 'guard 9: a guard that is not in the chunk files nothing, even with a no-actor flip at now()');
select ok(exists (select 1 from public.employees_status_audit where employee_id = pg_temp.gid(9) and old_status = 'on_sick_leave' and new_status = 'on_duty' and changed_at = now()),
  'guard 9: fixture: its flip is in the audit at now()');
select is((select count(*)::int from v_mv where n = 10), 0, 'guard 10: a person''s flip (changed_by set) files nothing');
select is((select count(*)::int from v_mv where n = 11), 0, 'guard 11: an old flip from a past transaction files nothing');
select is((select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.gid(12)), 0, 'guard 12: a new employee (insert branch) files no return');
select is((select status from public.employees where guard_code = '9900312'), 'on_duty', 'guard 12: the new employee exists');

-- the out-movements are exactly what the previous function filed
select is((select movement_type || '|' || detachment_id || '|' || effective_date || '|' || review_status || '|' || applied_to_status || '|' || prior_status || '|' || prior_detachment_id || '|' || notes
             from v_mv where n = 7),
  'awol_unverified|' || pg_temp.b1() || '|' || (select d from t_run) || '|acknowledged|true|on_sick_leave|' || pg_temp.b1()
    || '|Auto-filed by roster reseed — sheet moved status on_sick_leave → awol_unverified; sheet carries no dates, effective date = reseed run date',
  'out-movement unchanged: guard 7 (sick leave -> awol_unverified), every column');
select is((select movement_type || '|' || detachment_id || '|' || effective_date || '|' || review_status || '|' || applied_to_status || '|' || prior_status || '|' || prior_detachment_id || '|' || notes
             from v_mv where n = 8),
  'on_sick_leave|' || pg_temp.b1() || '|' || (select d from t_run) || '|acknowledged|true|on_duty|' || pg_temp.b1()
    || '|Auto-filed by roster reseed — sheet moved status on_duty → on_sick_leave; sheet carries no dates, effective date = reseed run date',
  'out-movement unchanged: guard 8 (on_duty -> sick leave), every column');
select is((select count(*)::int from v_mv where n in (7, 8) and status_audit_id is not null), 0, 'out-movements are recorded without a status_audit_id');
select is((select count(*)::int from v_mv where n in (7, 8)), 2, 'out-movements: exactly one row per out guard');

-- ---- 3. a re-run files nothing ---------------------------------------------------------------------------------------
-- 3a. in the same transaction (same now()): the flips are linked already, so none is filed twice and nothing raises
create temp table t_cnt as select (select count(*) from public.guard_movement_reports where guard_id in (select id from t_g)) as m,
                                  (select count(*) from public.roster_import_movements) as p;
select lives_ok($$ insert into t_res select 'rerun1', public._reseed_employees_run((select p from t_p1), true, (select d from t_apply_run), (select id from t_apply_run)) $$, 're-run in the same transaction: does not raise');
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
select is((select (r->'movements'->>'returns_filed')::int from t_res where k = 'rerun1'), 0, 're-run: returns_filed is 0');
select is((select (r->'movements'->>'returns_would_file')::int from t_res where k = 'rerun1'), 0, 're-run: returns_would_file is 0 (the status is no longer a change)');
select is((select (r->'movements'->>'filed')::int from t_res where k = 'rerun1'), 0, 're-run: the out-movements file nothing either');
select is((select count(*)::int from public.guard_movement_reports where guard_id in (select id from t_g)), (select m::int from t_cnt), 're-run: no movement was added');
-- 3b. as a later transaction would see it: the first chunk's stamps are older
select cmp_ok(pg_temp.age(array[1,2,3,4,5,6,7,8,13,18], 120, (select at from t_stamps where k = 'apply1')), '>', 0, '3b: the shift helper moved the first chunk''s rows (a helper that matches 0 rows would make the later re-run vacuous)');
select is((select count(*)::int from public.employees_status_audit where changed_at = (select at from t_stamps where k = 'apply1')), 0, '3b: nothing of the first chunk still carries its stamp');
select lives_ok($$ insert into t_res select 'rerun2', public._reseed_employees_run((select p from t_p1), true, (select d from t_apply_run), (select id from t_apply_run)) $$, 're-run as a later transaction: does not raise');
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
select is((select (r->'movements'->>'returns_filed')::int from t_res where k = 'rerun2'), 0, 'later re-run: returns_filed is 0');
select is((select count(*)::int from public.guard_movement_reports where guard_id in (select id from t_g)), (select m::int from t_cnt), 'later re-run: no movement was added');
select is((select count(*)::int from v_mv where status_audit_id is not null), (select count(*)::int from v_ret), 'later re-run: provenance links are unchanged and one per return');

-- ---- 4. [F1] two sheet rows for one guard ---------------------------------------------------------------------------
-- 14: rows (on_duty, awol_unverified)   15: rows (awol_unverified, on_duty): both on sick leave. The apply UPDATE writes the guard from ONE of the
-- two rows, so one of the two guards can have a return TARGET whose flip never happens: filing from the target would find no audit row and abort
-- the chunk. A return is filed only when the flip happened.
create temp table t_p2 as
  select jsonb_build_array(
    pg_temp.sr(14, 'on_duty'), pg_temp.sr(14, 'awol_unverified'),
    pg_temp.sr(15, 'awol_unverified'), pg_temp.sr(15, 'on_duty')
  ) as p;
select lives_ok($$ insert into t_res select 'apply2', public._reseed_employees_run((select p from t_p2), true, (select d from t_apply_run), (select id from t_apply_run)) $$, '[F1] two sheet rows per guard (on_duty + an out status): the chunk does not raise');
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
insert into t_stamps select 'apply2', pg_temp.chunk_stamp(array[14,15]);
select isnt((select at from t_stamps where k = 'apply2'), null::timestamptz, '[F1] the chunk''s stamp was captured (at least one of the two guards flipped)');
select is((select count(*)::int from v_ret where n = 14),
          (select count(*)::int from public.employees_status_audit a where a.employee_id = pg_temp.gid(14) and a.old_status = 'on_sick_leave' and a.new_status = 'on_duty' and a.changed_at = (select at from t_stamps where k = 'apply2')),
          '[F1] guard 14: returns filed = flips that happened');
select is((select count(*)::int from v_ret where n = 15),
          (select count(*)::int from public.employees_status_audit a where a.employee_id = pg_temp.gid(15) and a.old_status = 'on_sick_leave' and a.new_status = 'on_duty' and a.changed_at = (select at from t_stamps where k = 'apply2')),
          '[F1] guard 15: returns filed = flips that happened');
select is((select count(*)::int from v_ret where n = 14), (select (status = 'on_duty')::int from public.employees where id = pg_temp.gid(14)), '[F1] guard 14: a return exists exactly when the guard ended on_duty');
select is((select count(*)::int from v_ret where n = 15), (select (status = 'on_duty')::int from public.employees where id = pg_temp.gid(15)), '[F1] guard 15: a return exists exactly when the guard ended on_duty');
select is((select (r->'movements'->>'returns_filed')::int from t_res where k = 'apply2'), (select count(*)::int from v_ret where n in (14, 15)), '[F1] returns_filed counts the returns actually filed');
select is((select count(*)::int from v_ret where n in (14, 15) and status_audit_id is not null), (select count(*)::int from v_ret where n in (14, 15)), '[F1] every filed return is linked');
select is((select (r->'movements'->>'returns_would_file')::int from t_res where k = 'apply2'), 2, '[F1] the prospective count has one target per guard (the first qualifying row)');

-- 16: two QUALIFYING rows (on_duty at B1, borrowed at B2): one target, one flip, one return that agrees with where the guard ended
create temp table t_p3 as select jsonb_build_array(pg_temp.sr(16, 'on_duty', pg_temp.b1()), pg_temp.sr(16, 'borrowed', pg_temp.b2())) as p;
select lives_ok($$ insert into t_res select 'apply3', public._reseed_employees_run((select p from t_p3), true, (select d from t_apply_run), (select id from t_apply_run)) $$, 'two qualifying rows for one guard: one target, no unique violation');
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
select is((select (r->'movements'->>'returns_would_file')::int from t_res where k = 'apply3'), 1, 'two qualifying rows: one target');
select is((select count(*)::int from v_ret where n = 16), 1, 'two qualifying rows: exactly one return filed');
select is((select movement_type from v_ret where n = 16), (select case status when 'borrowed' then 'on_duty_borrowed' else 'assignment_order' end from public.employees where id = pg_temp.gid(16)),
  'two qualifying rows: the movement type agrees with the status the guard ended in');
select is((select detachment_id from v_ret where n = 16), (select detachment_id from public.employees where id = pg_temp.gid(16)), 'two qualifying rows: the movement sits on the detachment the guard ended in');
select is((select borrowed_to_detachment_id is not null from v_ret where n = 16), (select status = 'borrowed' from public.employees where id = pg_temp.gid(16)), 'two qualifying rows: borrowed_to_detachment_id is set exactly for a borrowed guard');
select is((select prior_detachment_id from v_ret where n = 16), pg_temp.b1(), 'two qualifying rows: prior_detachment_id is the pre-apply detachment');

-- 17: the sheet takes the guard OUT (by code) and BACK (by name) in one chunk: the guard is on_duty before and after, there is no return TARGET
-- (the pre-apply status is not an out-status), but the out -> on_duty flip happened and is filed; the pre-apply detachment comes from the movement target
create temp table t_p4 as select jsonb_build_array(pg_temp.sr(17, 'on_sick_leave', pg_temp.b2()), pg_temp.sr(17, 'on_duty', pg_temp.b2(), true)) as p;
select lives_ok($$ insert into t_res select 'apply4', public._reseed_employees_run((select p from t_p4), true, (select d from t_apply_run), (select id from t_apply_run)) $$, 'out and back in one chunk: does not raise');
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
select is((select (r->'movements'->>'returns_would_file')::int from t_res where k = 'apply4'), 0, 'out and back: no return target (the guard started on_duty)');
select is((select (r->'movements'->>'returns_filed')::int from t_res where k = 'apply4'), 1, 'out and back: the flip that happened is filed');
select is((select prior_status from v_ret where n = 17), 'on_sick_leave', 'out and back: prior_status is the out-status of the flip');
select is((select prior_detachment_id from v_ret where n = 17), pg_temp.b1(), 'out and back: prior_detachment_id is the pre-apply detachment (from the movement target)');
select is((select detachment_id from v_ret where n = 17), pg_temp.b2(), 'out and back: detachment_id is the post-apply detachment');
select is((select status_audit_id from v_ret where n = 17), pg_temp.flip(17, 'on_sick_leave', 'on_duty'), 'out and back: linked to the sick leave -> on_duty flip');

-- ---- 5. [C6] two leave/return cycles of one guard on one day (two chunks) -------------------------------------------------
insert into t_res select 'cycle1', public._reseed_employees_run(jsonb_build_array(pg_temp.sr(19, 'on_duty')), true, (select d from t_apply_run), (select id from t_apply_run));
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
insert into t_stamps select 'cycle1', pg_temp.chunk_stamp(array[19]);
select cmp_ok(pg_temp.age(array[19], 60, (select at from t_stamps where k = 'cycle1')), '>', 0, '[C6] the shift moved cycle 1''s rows');
insert into t_res select 'cycle2', public._reseed_employees_run(jsonb_build_array(pg_temp.sr(19, 'on_vacation_leave')), true, (select d from t_apply_run), (select id from t_apply_run));
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
insert into t_stamps select 'cycle2', pg_temp.chunk_stamp(array[19]);
select cmp_ok(pg_temp.age(array[19], 30, (select at from t_stamps where k = 'cycle2')), '>', 0, '[C6] the shift moved cycle 2''s rows');
insert into t_res select 'cycle3', public._reseed_employees_run(jsonb_build_array(pg_temp.sr(19, 'on_duty')), true, (select d from t_apply_run), (select id from t_apply_run));
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
insert into t_stamps select 'cycle3', pg_temp.chunk_stamp(array[19]);
select is((select (r->'movements'->>'returns_filed')::int from t_res where k = 'cycle1'), 1, 'cycle 1: the first return is filed');
select is((select (r->'movements'->>'filed')::int from t_res where k = 'cycle2'), 1, 'cycle 2: the second leave is filed');
select is((select (r->'movements'->>'returns_filed')::int from t_res where k = 'cycle3'), 1, 'cycle 3: the second return is filed');
select is((select count(*)::int from v_ret where n = 19), 2, 'two returns of one guard on one day are both filed (no same-day duplicate check)');
select is((select count(distinct status_audit_id)::int from v_ret where n = 19 and status_audit_id is not null), 2, 'the two returns link to two different flips');
select is((select array_agg(prior_status order by prior_status) from v_ret where n = 19), array['on_sick_leave', 'on_vacation_leave'], 'the two returns record the two leaves they close');
select is((select array_agg(created_at order by created_at) from v_ret where n = 19), array[(select at from t_stamps where k = 'cycle1') - interval '60 minutes', (select at from t_stamps where k = 'cycle3')], 'the two returns of one guard keep their own, ordered chunk stamps (cycle 1 aged, cycle 3 current)');
select is((select count(distinct effective_date)::int from v_ret where n = 19), 1, 'both returns carry the same effective_date');
select is((select effective_date from v_ret where n = 19 limit 1), (select d from t_run), 'and it is the run date');

-- ---- 7. [PR 4] stamping after the lock ------------------------------------------------------------------------------
-- 7a. one stamp for the whole first chunk (guards 1-8, 13, 18): every flip, out-movement and return carries it, none still carries now()
select is((select count(distinct s)::int from (
             select a.changed_at s from public.employees_status_audit a where a.employee_id in (select id from t_g where n in (1,2,3,4,5,6,7,8,13,18))
             union all select m.created_at from public.guard_movement_reports m where m.guard_id in (select id from t_g where n in (1,2,3,4,5,6,7,8,13,18)) and m.notes like 'Auto-filed by roster reseed%'
             union all select m.reviewed_at from public.guard_movement_reports m where m.guard_id in (select id from t_g where n in (1,2,3,4,5,6,7,8,13,18)) and m.notes like 'Auto-filed by roster reseed%') x), 1,
  '7a: every status flip, out-movement and return of the first chunk carries ONE stamp (changed_at = created_at = reviewed_at)');
select is((select count(*)::int from public.employees_status_audit a where a.employee_id in (select id from t_g where n in (1,2,3,4,5,6,7,8,13,18)) and a.changed_at = now())
          + (select count(*)::int from public.guard_movement_reports m where m.guard_id in (select id from t_g where n in (1,2,3,4,5,6,7,8,13,18)) and m.notes like 'Auto-filed by roster reseed%' and (m.created_at = now() or m.reviewed_at = now())), 0,
  '7a: no row of the first chunk still carries the transaction start');
select is((select count(*)::int from v_mv where n in (1,2,3,5,7,8,13,18)), 8, '7a: the stamp covers the 6 returns and the 2 out-movements (8 import movements)');

-- 7b. ORDERING: a writer that "committed first" (stamped clock_timestamp() BEFORE the call, like a filing that began after the import's
-- transaction start and committed before the import's UPDATE reached the guard) is always stamped EARLIER than the chunk.
create temp table t_comp as select clock_timestamp() as at;
insert into public.guard_movement_reports (guard_id, movement_type, detachment_id, effective_date, submitted_by, review_status, reviewed_at, applied_to_status, created_at)
  values (pg_temp.gid(30), 'on_sick_leave', pg_temp.b1(), (select d from t_run), pg_temp.person(), 'acknowledged', (select at from t_comp), true, (select at from t_comp));
insert into public.employees_status_audit (employee_id, old_status, new_status, changed_by, changed_at)
  values (pg_temp.gid(30), 'on_duty', 'on_sick_leave', pg_temp.person(), (select at from t_comp));
insert into t_res select 'order1', public._reseed_employees_run(jsonb_build_array(pg_temp.sr(30, 'on_duty')), true, (select d from t_apply_run), (select id from t_apply_run));
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
insert into t_stamps select 'order1', pg_temp.chunk_stamp(array[30]);
select cmp_ok((select at from t_stamps where k = 'order1'), '>', (select at from t_comp), '7b: the chunk stamp is strictly later than a competitor stamped before the call (the old now() stamp was EARLIER)');
select cmp_ok((select created_at from v_ret where n = 30), '>', (select at from t_comp), '7b: and so is the return filed for that guard');
select is((select (r->'movements'->>'returns_filed')::int from t_res where k = 'order1'), 1, '7b: the return was filed (the recorder''s changed_at = created_at check passed)');

-- 7c. TWO returns of one guard in ONE chunk: sheet rows by code (on_duty), by a prior code (on_vacation_leave) and by name (on_duty) flip the guard
-- sick -> on_duty -> vacation -> on_duty through the three UPDATE branches: two returns, three flips, one shared stamp, two different links
create temp table t_p5 as select jsonb_build_array(
    pg_temp.sr(20, 'on_duty'),
    jsonb_build_object('guard_code', '9900399', 'prev_codes', jsonb_build_array('9900320'), 'status', 'on_vacation_leave'),
    pg_temp.sr(20, 'on_duty', null, true)) as p;
select lives_ok($$ insert into t_res select 'apply5', public._reseed_employees_run((select p from t_p5), true, (select d from t_apply_run), (select id from t_apply_run)) $$, '7c: two leave cycles in one chunk: does not raise (the recorder links both)');
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
insert into t_stamps select 'apply5', pg_temp.chunk_stamp(array[20]);
select is((select (r->'movements'->>'returns_filed')::int from t_res where k = 'apply5'), 2, '7c: two returns are filed');
select is((select count(*)::int from v_ret where n = 20 and status_audit_id is not null), 2, '7c: both are linked');
select is((select count(distinct status_audit_id)::int from v_ret where n = 20), 2, '7c: to two different flips');
select is((select count(distinct changed_at)::int from public.employees_status_audit where employee_id = pg_temp.gid(20) and changed_by is null), 1, '7c: the three flips of the chunk share one stamp');
select is((select count(*)::int from public.employees_status_audit where employee_id = pg_temp.gid(20) and changed_by is null), 3, '7c: and there are three of them (sick -> duty -> vacation -> duty)');
select is((select array_agg(prior_status order by prior_status) from v_ret where n = 20), array['on_sick_leave', 'on_vacation_leave'], '7c: the returns close the two leaves');
select is((select count(*)::int from v_ret where n = 20 and created_at = (select at from t_stamps where k = 'apply5') and reviewed_at = (select at from t_stamps where k = 'apply5')), 2, '7c: both returns carry the chunk stamp');

-- 7d. the NOT EXISTS link guard still holds in a transaction where the flip is ALREADY linked (a second call in one transaction used to
-- exercise it through the shared now(); now every call has its own stamp, so a test-local trigger links the flip the moment it is written)
create function public.rfr_t_prelink() returns trigger language plpgsql as $f$
declare v_mid uuid;
begin
  insert into public.guard_movement_reports (guard_id, movement_type, detachment_id, effective_date, submitted_by, review_status)
    values (NEW.employee_id, 'assignment_order', 'd3d3d3d3-0000-4000-8000-0000000000b1', current_date, 'd3d3d3d3-0000-4000-8000-0000000000a1', 'pending') returning id into v_mid;
  insert into public.roster_import_movements (movement_id, run_day, created_at, import_effective_date, status_audit_id) values (v_mid, current_date, now(), current_date, NEW.id);
  return null;
end $f$;
create trigger rfr_t_prelink after insert on public.employees_status_audit for each row when (NEW.employee_id = 'd3d3d3d3-0000-4000-8000-000000000031'::uuid and NEW.changed_by is null)
  execute function public.rfr_t_prelink();
select lives_ok($$ insert into t_res select 'apply6', public._reseed_employees_run(jsonb_build_array(pg_temp.sr(31, 'on_duty')), true, (select d from t_apply_run), (select id from t_apply_run)) $$,
  '7d: a flip that is already linked is skipped by the NOT EXISTS guard (without it the unique status_audit_id would raise)');
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
select is((select (r->'movements'->>'returns_filed')::int from t_res where k = 'apply6'), 0, '7d: nothing is filed for the already-linked flip');
select is((select count(*)::int from v_ret where n = 31), 0, '7d: and no import return exists for it');
drop trigger rfr_t_prelink on public.employees_status_audit;

-- 7e. COSMETIC, pinned (plan Rev 2.2 item 5): after the re-stamp an import row's created_at (= the chunk stamp) is LATER than its
-- guard_movement_audit INSERT changed_at (the AFTER INSERT trigger stamps that with now(), the transaction start). MovementTimeline and the
-- activity feed show created_at; nothing orders one against the other.
select cmp_ok((select v.created_at from v_ret v where v.n = 30), '>',
  (select ga.changed_at from public.guard_movement_audit ga where ga.movement_id = (select id from v_ret where n = 30) and ga.op = 'insert'),
  '7e: a filed return''s created_at (chunk stamp) is later than its movement-audit INSERT entry (transaction start): cosmetic, by design');
select is((select ga.changed_at from public.guard_movement_audit ga where ga.movement_id = (select id from v_ret where n = 30) and ga.op = 'insert'), now(),
  '7e: the movement-audit INSERT entry still carries the transaction start');

-- ---- 8. (20270117110500) a status changed in the app AFTER the sheet's export day stays; the sheet still fills the rest -----------------------------
-- Failure caught: a stale sheet (exported the day before HR recorded a resignation / a return / a leave) turns the guard back, clears the end date and the
-- detachment, and files a movement or a return for a flip the app never made (#2588, #1710). Export day = the run's day (today, Manila).
--   50 resigned + end date + detachment b1 in the app, changed by a person 2 days after the export day; sheet: on_duty at b2 + a birth date
--   51 on_sick_leave in the app (a person changed it after the export day); sheet: on_duty            -> no return filed
--   52 on_duty in the app (a person returned it after the export day); sheet: on_maternity_leave      -> no movement filed
--   53 resigned, the app change was ON the export day (23:59 Manila); sheet: on_duty                  -> the sheet applies (not after)
--   54 resigned, the app change was the day BEFORE the export day; sheet: on_duty                     -> the sheet applies
--   55 resigned, a row dated after the export day written by the import itself (no actor, RECORDED in roster_import_status_audit); sheet: on_duty -> the sheet applies
--   56 resigned, a row dated after the export day with no actor that the import did NOT write (a service-role change such as the guard-request cron's, inside the
--      still-open run's window); sheet: on_duty -> kept as the app has it (the old time-window rule took it for the import's: R1-B1)
--   57 resigned in the app with end date X at the sheet's detachment, an app change after the export day; sheet: resigned, same detachment, a different exit date
--      -> kept, and listed: the only value the sheet's row would have changed is the end date (R1-B3)
insert into t_g select n, format('d3d3d3d3-0000-4000-8000-%s', lpad(n::text, 12, '0'))::uuid, '99003' || lpad(n::text, 2, '0') from generate_series(50, 57) n;
insert into public.employees (id, employee_type, status, detachment_id, end_date, first_name, last_name, guard_code, start_date)
  select g.id, 'guard', x.status, pg_temp.b1(), case when x.status = 'resigned' then (select d from t_run) - 10 end, 'pgtap', 'rfr' || g.n, g.code, (select d from t_run) - 400
    from t_g g join (values (50, 'resigned'), (51, 'on_sick_leave'), (52, 'on_duty'), (53, 'resigned'), (54, 'resigned'), (55, 'resigned'), (56, 'resigned'), (57, 'resigned')) x(n, status) on x.n = g.n
   where g.n between 50 and 57;
-- the audit rows (an UPDATE OF status would stamp now(); the dates here are what the cases are about). Noon Manila, N days from the export day.
create function pg_temp.pht_noon(p_plus int) returns timestamptz language sql as $f$ select (((select d from t_run) + p_plus)::timestamp + interval '12 hours') at time zone 'Asia/Manila' $f$;
insert into public.employees_status_audit (employee_id, old_status, new_status, changed_by, changed_at) values
  (pg_temp.gid(50), 'on_duty', 'resigned', pg_temp.person(), pg_temp.pht_noon(2)),
  (pg_temp.gid(51), 'on_duty', 'on_sick_leave', pg_temp.person(), pg_temp.pht_noon(1)),
  (pg_temp.gid(52), 'on_sick_leave', 'on_duty', pg_temp.person(), pg_temp.pht_noon(3)),
  (pg_temp.gid(53), 'on_duty', 'resigned', pg_temp.person(), ((select d from t_run)::timestamp + interval '23 hours 59 minutes') at time zone 'Asia/Manila'),
  (pg_temp.gid(54), 'on_duty', 'resigned', pg_temp.person(), pg_temp.pht_noon(-1)),
  (pg_temp.gid(55), 'on_duty', 'resigned', null, pg_temp.pht_noon(2)),
  (pg_temp.gid(56), 'on_duty', 'resigned', null, pg_temp.pht_noon(2)),
  (pg_temp.gid(57), 'on_duty', 'resigned', pg_temp.person(), pg_temp.pht_noon(2));
insert into public.roster_import_status_audit (audit_id) select a.id from public.employees_status_audit a where a.employee_id = pg_temp.gid(55) and a.changed_by is null;
create temp table t_p8 as
  select jsonb_build_array(
    jsonb_build_object('guard_code', (select code from t_g where n = 50), 'status', 'on_duty', 'detachment_id', pg_temp.b2(), 'birth_date', '1990-01-01'),
    pg_temp.sr(51, 'on_duty'), pg_temp.sr(52, 'on_maternity_leave'), pg_temp.sr(53, 'on_duty', pg_temp.b2()), pg_temp.sr(54, 'on_duty', pg_temp.b2()), pg_temp.sr(55, 'on_duty', pg_temp.b2()), pg_temp.sr(56, 'on_duty', pg_temp.b2()),
    jsonb_build_object('guard_code', (select code from t_g where n = 57), 'status', 'resigned', 'detachment_id', pg_temp.b1(), 'date_resigned', ((select d from t_run) - 5)::text)) as p;

insert into t_res select 'dry8', public._reseed_employees_run((select p from t_p8), false, (select d from t_apply_run));
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
select is((select (r->'app_status_kept'->>'guards')::int from t_res where k = 'dry8'), 5, '8 dry run: five guards are reported as kept as the app has them (50, 51, 52, 56, 57)');
select is((select array_agg(x->>'guard_code' order by x->>'guard_code') from t_res, jsonb_array_elements(r->'samples'->'app_status_kept') x where k = 'dry8'),
  (select array_agg(code order by code) from t_g where n in (50, 51, 52, 56, 57)), '8 dry run: the sample names exactly those five (not the on-day, the day-before or the recorded import-written one); 56 = a service-role change is not the import''s; 57 = only its exit date was suppressed');
select is((select x - 'guard_code' - 'name' from t_res, jsonb_array_elements(r->'samples'->'app_status_kept') x where k = 'dry8' and x->>'guard_code' = (select code from t_g where n = 50)),
  jsonb_build_object('employee_id', pg_temp.gid(50), 'sheet_status', 'on_duty', 'app_status', 'resigned', 'changed_on', ((select d from t_run) + 2)::text,
                     'sheet_detachment', 'pgtap-rfr detachment 2', 'app_detachment', 'pgtap-rfr detachment 1'), '8 dry run: the sample carries the guard''s id, the sheet status, the app status, the date of the app change and both stores (#3166)');
select is((select x->>'name' from t_res, jsonb_array_elements(r->'samples'->'app_status_kept') x where k = 'dry8' and x->>'guard_code' = (select code from t_g where n = 50)), (select e.full_name from public.employees e where e.guard_code = (select code from t_g where n = 50)), '8 dry run: ... and the guard''s name');
select is((select (r->'movements'->>'would_file')::int from t_res where k = 'dry8'), 0, '8 dry run: no out-movement is counted for guard 52 (its status stays)');
select is((select (r->'movements'->>'returns_would_file')::int from t_res where k = 'dry8'), 0, '8 dry run: no return is counted for guard 51 (the other four are not on an out status)');
select is((select (r->'changes'->>'status')::int from t_res where k = 'dry8'), 3, '8 dry run: only the three guards the sheet may still change (53, 54, 55) count as status changes');
select is((select (r->'changes'->>'end_date')::int from t_res where k = 'dry8'), 3, '8 dry run: only the exit dates of 53, 54, 55 count as end-date changes (the kept 50 and 57 do not)');

insert into t_res select 'apply8', public._reseed_employees_run((select p from t_p8), true, (select d from t_apply_run), (select id from t_apply_run));
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
select is((select array[status, end_date::text, detachment_id::text] from public.employees where id = pg_temp.gid(50)),
  array['resigned', ((select d from t_run) - 10)::text, pg_temp.b1()::text], '8 apply: the app''s resignation, end date and detachment survive an on-duty sheet row');
select is((select birth_date::text from public.employees where id = pg_temp.gid(50)), '1990-01-01', '8 apply: ... while the other details of the same guard still come from the sheet');
select is((select status from public.employees where id = pg_temp.gid(51)), 'on_sick_leave', '8 apply: the app''s leave stays');
select is((select status from public.employees where id = pg_temp.gid(52)), 'on_duty', '8 apply: the app''s return to duty stays');
select is((select array[status, end_date::text] from public.employees where id = pg_temp.gid(56)), array['resigned', ((select d from t_run) - 10)::text], '8 apply: a service-role status change by something else, inside the open run''s window, is still the app''s and stays');
select is((select end_date from public.employees where id = pg_temp.gid(57)), (select d from t_run) - 10, '8 apply: the app''s end date stays when the sheet gives another exit date');
select is((select count(*)::int from v_mv where n in (50, 51, 52)), 0, '8 apply: no movement and no return is filed for the three kept guards');
select is((select count(*)::int from public.employees_status_audit a where a.employee_id in (pg_temp.gid(50), pg_temp.gid(51), pg_temp.gid(52))), 3, '8 apply: no new status flip is recorded for them (only the three fixture rows)');
select is((select array_agg(status order by n) from public.employees e join t_g g on g.id = e.id where g.n in (53, 54, 55)), array['on_duty', 'on_duty', 'on_duty'],
  '8 apply: an app change ON the export day, the day before it, or written by the import itself does not protect: the sheet applies');
select is((select array_agg(detachment_id order by n) from public.employees e join t_g g on g.id = e.id where g.n in (53, 54, 55)), array[pg_temp.b2(), pg_temp.b2(), pg_temp.b2()], '8 apply: ... with the sheet''s detachment');
select is((select (r->'app_status_kept'->>'guards')::int from t_res where k = 'apply8'), 5, '8 apply: the report counts the same five kept guards');
select is((select count(*)::int from public.roster_import_status_audit w join public.employees_status_audit a on a.id = w.audit_id
            where a.employee_id in (pg_temp.gid(53), pg_temp.gid(54)) and a.new_status = 'on_duty' and a.changed_by is null), 2, '8 apply: the status flips the chunk wrote itself (53, 54) are recorded as the import''s');
select is((select count(*)::int from public.roster_import_status_audit w join public.employees_status_audit a on a.id = w.audit_id where a.employee_id = pg_temp.gid(56)), 0, '8 apply: ... and a change by something else (56) is not');
select is((select count(*)::int from v_ret where n in (53, 54, 55)), 0, '8 apply: the resigned guards are not on an out status, so no return is filed for them');
-- no export day (a dry run without one): nothing is kept, today''s behaviour
insert into t_res select 'dry8b', public._reseed_employees_run(jsonb_build_array(pg_temp.sr(50, 'on_duty')), false);
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
select is((select (r->'app_status_kept'->>'guards')::int from t_res where k = 'dry8b'), 0, '8 no export day: no guard is kept');
-- every kept guard is listed, not the first twelve (R1-B4): 13 guards, the app's change after the export day, a sheet that disagrees
insert into t_g select n, format('d3d3d3d3-0000-4000-8000-%s', lpad(n::text, 12, '0'))::uuid, '99003' || lpad(n::text, 2, '0') from generate_series(60, 72) n;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, guard_code, start_date)
  select g.id, 'guard', 'on_vacation_leave', pg_temp.b1(), 'pgtap', 'rfr' || g.n, g.code, (select d from t_run) - 400 from t_g g where g.n between 60 and 72;
insert into public.employees_status_audit (employee_id, old_status, new_status, changed_by, changed_at)
  select g.id, 'on_duty', 'on_vacation_leave', pg_temp.person(), pg_temp.pht_noon(1) from t_g g where g.n between 60 and 72;
insert into t_res select 'dry8c', public._reseed_employees_run((select jsonb_agg(pg_temp.sr(n, 'on_duty')) from generate_series(60, 72) n), false, (select d from t_apply_run));
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
select is((select jsonb_array_length(r->'samples'->'app_status_kept') from t_res where k = 'dry8c'), 13, '8 dry run: all 13 kept guards are in the list, not the first 12');

-- ---- 9. (20270120100500, #2945) a TRANSFER made in the app after the sheet's export day stays; the status does not change, so employees_status_audit has no row ----
-- Failure caught: a guard moved in the app from store A to store B after the export day (status stays on_duty, so no status audit row) is silently moved back to A by an older
-- sheet that still says A. Evidence = employees_detachment_audit, fed by a trigger on employees.detachment_id.
--   90 on_duty at b1; a real UPDATE moves it to b2 now (the trigger's row is dated today, Manila); sheet: on_duty at b1, export day = yesterday
insert into t_g select n, format('d3d3d3d3-0000-4000-8000-%s', lpad(n::text, 12, '0'))::uuid, '99003' || lpad(n::text, 2, '0') from generate_series(90, 95) n;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, guard_code, start_date)
  select g.id, 'guard', 'on_duty', pg_temp.b1(), 'pgtap', 'rfr' || g.n, g.code, (select d from t_run) - 400 from t_g g where g.n between 90 and 95;
update public.employees set detachment_id = pg_temp.b2() where id = pg_temp.gid(90);
insert into t_res select 'dry9a', public._reseed_employees_run(jsonb_build_array(pg_temp.sr(90, 'on_duty', pg_temp.b1())), false, (select d from t_run) - 1);
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
select is((select array_agg(x->>'guard_code') from t_res, jsonb_array_elements(r->'samples'->'app_status_kept') x where k = 'dry9a'), array[(select code from t_g where n = 90)],
  '9 dry run: a guard transferred in the app after the export day is listed as kept even though its status never changed');
select is((select x - 'guard_code' - 'name' from t_res, jsonb_array_elements(r->'samples'->'app_status_kept') x where k = 'dry9a'),
  jsonb_build_object('employee_id', pg_temp.gid(90), 'sheet_status', 'on_duty', 'app_status', 'on_duty', 'changed_on', (select d from t_run)::text,
                     'sheet_detachment', 'pgtap-rfr detachment 1', 'app_detachment', 'pgtap-rfr detachment 2'),
  '9 dry run: the entry shows the sheet''s store and the app''s store, so the preview says which transfer is kept');
select is((select (r->'changes'->>'detachment')::int from t_res where k = 'dry9a'), 0, '9 dry run: the sheet''s move back is not counted as a detachment change');

-- apply, one open run on the run day (export day = today, Manila). The rows below are dated by hand (the trigger stamps now(), the run day itself; an app change AFTER the export day is dated tomorrow noon).
--   93 transferred b1 -> b2 in the app, the audit row dated tomorrow (after the export day); sheet: b1                  -> stays at b2, no movement, listed
--   94 transferred b1 -> b2 in the app the SAME Manila day as the export day (not after); sheet: b1                      -> the sheet applies (b1): catches an off-by-one that lets a same-day app move win
--   92 the sheet itself moves it (b1 -> b2) in run 9; a later run (10) with the same export day says b1                   -> run 9's own move is stamped with run 9, so run 10 applies b1:
--      catches a missing or wrong stamp that makes every imported move look like an app transfer and freezes the guard
create temp table t_run9 (id bigint, d date);
with r as (insert into public.roster_import_runs (run_day, started_at) values ((select d from t_run), now()) returning run_id, run_day)
  insert into t_run9 select run_id, run_day from r;
update public.employees set detachment_id = pg_temp.b2() where id in (pg_temp.gid(93), pg_temp.gid(94));
update public.employees_detachment_audit set changed_at = pg_temp.pht_noon(1) where employee_id = pg_temp.gid(93);
insert into t_res select 'apply9a', public._reseed_employees_run(jsonb_build_array(pg_temp.sr(93, 'on_duty', pg_temp.b1()), pg_temp.sr(94, 'on_duty', pg_temp.b1())), true, (select d from t_run9), (select id from t_run9));
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
select is((select detachment_id from public.employees where id = pg_temp.gid(93)), pg_temp.b2(), '9 apply: the guard the app transferred after the export day stays at the app''s store, not the sheet''s');
select is((select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.gid(93)), 0, '9 apply: ... and no movement or return is filed for it');
select is((select array_agg(x->>'guard_code') from t_res, jsonb_array_elements(r->'samples'->'app_status_kept') x where k = 'apply9a'), array[(select code from t_g where n = 93)],
  '9 apply: only the transferred guard is reported as kept');
select is((select detachment_id from public.employees where id = pg_temp.gid(94)), pg_temp.b1(), '9 apply: an app transfer on the export day itself does not protect: the sheet''s store applies');

insert into t_res select 'apply9b', public._reseed_employees_run(jsonb_build_array(pg_temp.sr(92, 'on_duty', pg_temp.b2())), true, (select d from t_run9), (select id from t_run9));
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
select is((select array[e.detachment_id::text, t.import_run_id::text] from public.employees e join public.employees_detachment_audit t on t.employee_id = e.id where e.id = pg_temp.gid(92)),
  array[pg_temp.b2()::text, (select id::text from t_run9)], '9 apply: the sheet''s own move is recorded with the run''s id (the stamp)');
-- run 9 ends; its move now counts as dated after the export day (tomorrow), and a second run with the same export day says b1
select is((select count(*)::int from public.employees_detachment_audit where employee_id = pg_temp.gid(92)), 1, '9 apply: exactly one audit row for the sheet''s move');
update public.employees_detachment_audit set changed_at = pg_temp.pht_noon(1) where employee_id = pg_temp.gid(92);
update public.roster_import_runs set finished_at = now(), ok = true where run_id = (select id from t_run9);
create temp table t_run10 (id bigint, d date);
with r as (insert into public.roster_import_runs (run_day, started_at) values ((select d from t_run), now()) returning run_id, run_day)
  insert into t_run10 select run_id, run_day from r;
insert into t_res select 'apply9c', public._reseed_employees_run(jsonb_build_array(pg_temp.sr(92, 'on_duty', pg_temp.b1())), true, (select d from t_run10), (select id from t_run10));
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
select is((select detachment_id from public.employees where id = pg_temp.gid(92)), pg_temp.b1(), '9 apply: a later run is not stopped by the import''s own earlier move: the guard goes to the sheet''s store');
select is((select (r->'app_status_kept'->>'guards')::int from t_res where k = 'apply9c'), 0, '9 apply: ... and nothing is reported as kept');
select is((select count(*)::int from public.employees_detachment_audit where employee_id = pg_temp.gid(92) and import_run_id = (select id from t_run10)), 1, '9 apply: the later run''s own move carries its id');
update public.roster_import_runs set finished_at = now(), ok = true where run_id = (select id from t_run10);

-- permissions: the table holds who moved whom and when, and the import trusts it, so no session role may forge it and anon reads nothing; a signed-in session may READ it (20270123110500, #3061: the guard profile's Site history, scoped by employees_detachment_audit_read; proved in site_history_read_scope.test.sql); the trigger writes it on behalf of any session
select is((select array[has_table_privilege('authenticated', 'public.employees_detachment_audit', 'select'), has_table_privilege('authenticated', 'public.employees_detachment_audit', 'insert'),
                        has_table_privilege('anon', 'public.employees_detachment_audit', 'select'), has_table_privilege('anon', 'public.employees_detachment_audit', 'insert')]),
  array[true, false, false, false], '9 deny: authenticated cannot insert and anon can neither read nor insert employees_detachment_audit (a session could forge a transfer date to freeze a guard)');
select throws_ok($$ do $x$ begin set local role authenticated; insert into public.employees_detachment_audit (employee_id) values (gen_random_uuid()); end $x$ $$, '42501', null, '9 deny: an authenticated session inserting into the table gets permission denied');
select is((select array[has_table_privilege('service_role', 'public.employees_detachment_audit', 'select'), has_table_privilege('service_role', 'public.employees_detachment_audit', 'insert'),
                        has_function_privilege('service_role', 'public.log_employee_detachment_change()', 'execute'), has_function_privilege('authenticated', 'public.log_employee_detachment_change()', 'execute')]),
  array[true, true, true, false], '9 allow: service_role can read and write the table and run the trigger function; authenticated cannot run the trigger function');
select set_config('request.jwt.claim.sub', 'd3d3d3d3-0000-4000-8000-0000000000a1', true);
select set_config('request.jwt.claims', '{"sub":"d3d3d3d3-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
update public.employees set detachment_id = pg_temp.b2() where id = pg_temp.gid(95);
update public.employees set detachment_id = pg_temp.b2(), last_name = 'rfr95b' where id = pg_temp.gid(95);
select is((select array[count(*)::text, min(changed_by::text), min(old_detachment_id::text), min(new_detachment_id::text)] from public.employees_detachment_audit where employee_id = pg_temp.gid(95)),
  array['1', pg_temp.person()::text, pg_temp.b1()::text, pg_temp.b2()::text],
  '9 allow: a session''s change of a guard''s store writes one row with the actor and both stores; a later update that leaves the store as it is writes none');
-- a transfer's date is the moment the trigger ran, not the transaction start (a write that waited on a lock across Manila midnight must not be dated the day before the export day):
-- inside this one transaction now() is frozen, so a row dated now() would not be later than it
select ok((select changed_at > now() from public.employees_detachment_audit where employee_id = pg_temp.gid(95)),
  '9 allow: the audit row is dated by the clock when the trigger ran (clock_timestamp), not by the transaction start');
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claims', '', true);

-- ---- 9d. (20270121150500, #3078) the employee repoint of a store merge is not an app transfer; a person's transfer still is ----
-- Failure caught: a merged store's guards read as "transferred in the app after the export day", so an older sheet that still lists the old store is ignored for all of them
-- (and a person's real transfer, which must still win, being ignored because a merge ran in the same transaction). The merge row is the one merge_detachment writes first
-- (merge_txid defaults to this transaction); the UPDATE below is the trigger's input, exactly as merge_detachment's repoint is.
--   96 repointed b1 -> b3 while this transaction has the merge row b1 -> b3     -> audit row carries the merge id: the sheet (b1) applies, not listed as kept
--   97 moved b1 -> b2 by a plain UPDATE, the merge row being for the pair b1 -> b3 -> untagged: kept as the app has it (listed, with its employee id)
insert into public.detachments (id, name, area, city, client_id, start_date, status, reliever_ratio) values
  ('d3d3d3d3-0000-4000-8000-0000000000b3', 'pgtap-rfr detachment 3', 'NCR', 'Pgtap City', 'd3d3d3d3-0000-4000-8000-0000000000c1', '2025-01-01', 'operational', '4:1');
insert into t_g select n, format('d3d3d3d3-0000-4000-8000-%s', lpad(n::text, 12, '0'))::uuid, '99003' || lpad(n::text, 2, '0') from generate_series(96, 97) n;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, guard_code, start_date)
  select g.id, 'guard', 'on_duty', pg_temp.b1(), 'pgtap', 'rfr' || g.n, g.code, (select d from t_run) - 400 from t_g g where g.n between 96 and 97;
create temp table t_merge9 (id uuid);
with m as (insert into public.detachment_merges (src_id, src_snapshot, dst_id) values (pg_temp.b1(), '{}'::jsonb, 'd3d3d3d3-0000-4000-8000-0000000000b3') returning id) insert into t_merge9 select id from m;
update public.employees set detachment_id = 'd3d3d3d3-0000-4000-8000-0000000000b3' where id = pg_temp.gid(96);
update public.employees set detachment_id = pg_temp.b2() where id = pg_temp.gid(97);
select is((select merge_id from public.employees_detachment_audit where employee_id = pg_temp.gid(96)), (select id from t_merge9), '9d: the repoint under a merge row of this transaction carries that merge''s id');
select is((select merge_id from public.employees_detachment_audit where employee_id = pg_temp.gid(97)), null, '9d deny: a plain transfer while the transaction holds a merge row for another pair has no merge id');
select is((select merge_id from public.employees_detachment_audit where employee_id = pg_temp.gid(95)), null, '9d deny: a plain transfer in a transaction with no merge row has no merge id');
insert into t_res select 'dry9d', public._reseed_employees_run(jsonb_build_array(pg_temp.sr(96, 'on_duty', pg_temp.b1()), pg_temp.sr(97, 'on_duty', pg_temp.b1())), false, (select d from t_run) - 1);
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
select is((select array_agg(x->>'guard_code') from t_res, jsonb_array_elements(r->'samples'->'app_status_kept') x where k = 'dry9d'), array[(select code from t_g where n = 97)],
  '9d: only the person''s transfer is kept; the merge repoint is not (the sheet''s store applies to guard 96)');
select is((select (x->>'employee_id')::uuid from t_res, jsonb_array_elements(r->'samples'->'app_status_kept') x where k = 'dry9d'), pg_temp.gid(97), '9d: the kept entry carries the guard''s employee id (#3166)');
select is((select (r->'app_status_kept'->>'guards')::int from t_res where k = 'dry9d'), 1, '9d: the count of kept guards is one (the key and the count are unchanged)');
select is((select (r->'changes'->>'detachment')::int from t_res where k = 'dry9d'), 1, '9d: the sheet''s move of the merged guard back to b1 is counted (the sheet applies)');

-- 9e. (R4-B1) the migration's check for merge moves written BEFORE 20270121150500 (merge_id NULL after the ADD COLUMN). merge_detachment records no employee ids, so a row of an old merge
-- cannot be told from a transfer made before that merge in the same transaction or savepoint; the migration tags nothing and RAISEs while such a row exists. The DO block below is the
-- migration's check (keep it identical), run over rows shaped like the ones the old trigger wrote. Failure caught: a transfer made just before a merge in the same savepoint was tagged as the
-- merge's own move (an earlier xmin-based UPDATE did), so an older sheet overwrote that guard's app-made status; and an ambiguous row slipping through the check unnoticed.
-- Merge row t_merge9 is b1 -> b3, merged_at = this transaction's start.
create temp table t_bf (label text, id bigint);
with ins as (
  insert into public.employees_detachment_audit (employee_id, old_detachment_id, new_detachment_id, changed_at, import_run_id)
  select pg_temp.gid(96), pg_temp.b1(), 'd3d3d3d3-0000-4000-8000-0000000000b3', v.at, v.run
    from (values ('old merge row', clock_timestamp(), null::bigint),
                 ('before the merge', (select merged_at - interval '1 day' from public.detachment_merges where id = (select id from t_merge9)), null),
                 ('import own move', clock_timestamp(), (select id from t_run10))) v(label, at, run)
  returning id, import_run_id, changed_at)
insert into t_bf select case when import_run_id is not null then 'import own move' when changed_at < now() then 'before the merge' else 'old merge row' end, id from ins;
-- a transfer by a person, then a merge of the same pair, in one savepoint (the R4-B1 case): the transfer is written first and carries the same xmin as the merge's own repoint row.
-- Pair b2 -> b3, a pair no other row of this section uses.
create temp table t_sp9 (id uuid);
do $x$ declare i bigint; m uuid; begin
  insert into public.employees_detachment_audit (employee_id, old_detachment_id, new_detachment_id, changed_at) values (pg_temp.gid(95), pg_temp.b2(), 'd3d3d3d3-0000-4000-8000-0000000000b3', clock_timestamp()) returning id into i;
  insert into t_bf values ('transfer before the merge, same savepoint', i);
  insert into public.detachment_merges (src_id, src_snapshot, dst_id) values (pg_temp.b2(), '{}'::jsonb, 'd3d3d3d3-0000-4000-8000-0000000000b3') returning id into m;
  insert into t_sp9 values (m);
  insert into public.employees_detachment_audit (employee_id, old_detachment_id, new_detachment_id, changed_at) values (pg_temp.gid(96), pg_temp.b2(), 'd3d3d3d3-0000-4000-8000-0000000000b3', clock_timestamp()) returning id into i;
  insert into t_bf values ('savepoint merge', i);
exception when others then raise; end $x$;
select throws_like($t$do $bf$
declare
  v_n bigint;
begin
  select count(distinct a.id) into v_n
    from public.employees_detachment_audit a
    join public.detachment_merges m on m.src_id = a.old_detachment_id and m.dst_id = a.new_detachment_id
   where a.merge_id is null and a.import_run_id is null and a.changed_at >= m.merged_at;
  if v_n > 0 then
    raise exception '20270121150500: % employees_detachment_audit row(s) could be the repoint of an earlier store merge (same store pair as a detachment_merges row, changed_at >= merged_at, merge_id NULL); they cannot be told from a transfer made before the merge. Settle them by hand before applying', v_n;
  end if;
end
$bf$$t$,
  '20270121150500: 3 employees_detachment_audit row(s) could be the repoint of an earlier store merge%',
  '9e deny: with a src -> dst row dated at or after its merge row and untagged (old merge row, a transfer before the merge in the same savepoint, the savepoint merge''s own row) the migration refuses and names the count');
select is((select count(*)::int from public.employees_detachment_audit a join t_bf b on b.id = a.id where a.merge_id is not null), 0, '9e: no row is tagged (nothing is guessed)');
-- rows the check must not count: dated before the merge, the roster import's own move, a move to another store pair, a row the new trigger already tagged (guards 96 / 97, written in 9d)
delete from public.employees_detachment_audit where id in (select id from t_bf where label in ('old merge row', 'transfer before the merge, same savepoint', 'savepoint merge'));
select lives_ok($t$do $bf$
declare
  v_n bigint;
begin
  select count(distinct a.id) into v_n
    from public.employees_detachment_audit a
    join public.detachment_merges m on m.src_id = a.old_detachment_id and m.dst_id = a.new_detachment_id
   where a.merge_id is null and a.import_run_id is null and a.changed_at >= m.merged_at;
  if v_n > 0 then
    raise exception '20270121150500: % employees_detachment_audit row(s) could be the repoint of an earlier store merge (same store pair as a detachment_merges row, changed_at >= merged_at, merge_id NULL); they cannot be told from a transfer made before the merge. Settle them by hand before applying', v_n;
  end if;
end
$bf$$t$, '9e allow: with no ambiguous row left (the rest: dated before the merge, the import''s own move, another store pair, a row the trigger tagged) the check passes and is a no-op');
delete from public.employees_detachment_audit where id in (select id from t_bf);
delete from public.detachment_merges where id in (select id from t_sp9);

-- ---- 9f. (R2-B2, R2-B3) the chunk's own transaction: a store that vanished after the runner's re-read, and the id of a guard the chunk inserted ----
-- Failure caught (B2): a store deleted by a merge after the runner's per-chunk re-read (the sheet row still carries its id) made the employee INSERT fail on its foreign key and abort the
-- chunk after the earlier chunks had committed. Failure caught (B3): a licence-list entry of a guard the chunk inserted carried a null employee_id, so a guard code that changes hands
-- between chunks let the later entry delete the earlier guard's warning.
--   new guard 98 at b1 (missing licence)          -> listed with the id of the employee the chunk inserted
--   new guard 99 at a store that does not exist   -> inserted with no store, the chunk does not abort
--   existing guard 96 at b3, sheet names the missing store -> keeps the app's store
create temp table t_run11 (id bigint, d date);
with r as (insert into public.roster_import_runs (run_day, started_at) values ((select d from t_run), now()) returning run_id, run_day)
  insert into t_run11 select run_id, run_day from r;
select lives_ok($$ insert into t_res select 'apply9f', public._reseed_employees_run(jsonb_build_array(
    jsonb_build_object('guard_code', '9900998', 'name', 'rfr98, pgtap', 'status', 'on_duty', 'detachment_id', pg_temp.b1()),
    jsonb_build_object('guard_code', '9900999', 'name', 'rfr99, pgtap', 'status', 'on_duty', 'detachment_id', 'd3d3d3d3-0000-4000-8000-0000000000ee'),
    pg_temp.sr(96, 'on_duty', 'd3d3d3d3-0000-4000-8000-0000000000ee')), true, (select d from t_run11), (select id from t_run11)) $$,
  '9f allow: a chunk naming a store that no longer exists is applied, not aborted on the employees foreign key');
drop table if exists _roster_in, _prior_code_desired, _movement_targets, _return_targets;
select is((select detachment_id from public.employees where guard_code = '9900999'), null, '9f: the guard the sheet files at the missing store is inserted with no store');
select is((select detachment_id from public.employees where id = pg_temp.gid(96)), 'd3d3d3d3-0000-4000-8000-0000000000b3'::uuid, '9f: an existing guard the sheet files at the missing store keeps the app''s store');
select is((select count(*)::int from t_res, jsonb_array_elements(r->'licence_blocked_on_duty') x where k = 'apply9f' and x->>'guard_code' = '9900998' and (x->>'employee_id')::uuid = (select id from public.employees where guard_code = '9900998')),
  1, '9f: the licence entry of a guard the chunk inserted carries that guard''s employee id');
select is((select count(*)::int from t_res, jsonb_array_elements(r->'licence_blocked_on_duty') x where k = 'apply9f' and x ? '_rid'), 0, '9f: no entry leaks the internal row marker');
update public.roster_import_runs set finished_at = now(), ok = true where run_id = (select id from t_run11);

-- 9g. (R3-B3) two new guards with no code and the same name, at two stores, with no licence date: each licence entry carries the id of the guard the chunk created for THAT row.
-- Failure caught: both entries looked the new guard up by name and took the same (newest) employee, so one guard's warning was lost and the other was listed twice.
create temp table t_run12 (id bigint, d date);
with r as (insert into public.roster_import_runs (run_day, started_at) values ((select d from t_run), now()) returning run_id, run_day)
  insert into t_run12 select run_id, run_day from r;
select lives_ok($$ insert into t_res select 'apply9g', public._reseed_employees_run(jsonb_build_array(
    jsonb_build_object('name', 'rfr twin, pgtap', 'status', 'on_duty', 'detachment_id', pg_temp.b1()),
    jsonb_build_object('name', 'rfr twin, pgtap', 'status', 'on_duty', 'detachment_id', pg_temp.b2())), true, (select d from t_run12), (select id from t_run12)) $$,
  '9g allow: a chunk with two new codeless guards of the same name is applied');
drop table if exists _roster_in, _prior_code_desired, _movement_targets, _return_targets;
select is((select count(distinct (x->>'employee_id')::uuid)::int from t_res, jsonb_array_elements(r->'licence_blocked_on_duty') x where k = 'apply9g' and x->>'name' = 'rfr twin, pgtap'
            and (x->>'employee_id')::uuid in (select id from public.employees where full_name = 'rfr twin, pgtap')),
  2, '9g: the two licence entries carry two different employee ids, both of guards the chunk created');
update public.roster_import_runs set finished_at = now(), ok = true where run_id = (select id from t_run12);

-- the one-time backfill of the rows written before the migration marks only rows with direct evidence of import authorship (R3-B1): two guards resigned in the app with a
-- no-actor audit row dated after the export day, both inside a CLOSED run's window (the old time-window rule would have marked both as the import's).
--   80 nothing ties the row to the import (a service-role change such as the guard-request cron's)            -> not recorded, kept as the app has it
--   81 the import filed a movement for the guard with the audit row's own stamp (created_at = changed_at)    -> recorded, the sheet applies
insert into t_g select n, format('d3d3d3d3-0000-4000-8000-%s', lpad(n::text, 12, '0'))::uuid, '99003' || lpad(n::text, 2, '0') from generate_series(80, 81) n;
insert into public.employees (id, employee_type, status, detachment_id, end_date, first_name, last_name, guard_code, start_date)
  select g.id, 'guard', 'resigned', pg_temp.b1(), (select d from t_run) - 10, 'pgtap', 'rfr' || g.n, g.code, (select d from t_run) - 400 from t_g g where g.n between 80 and 81;
insert into public.employees_status_audit (employee_id, old_status, new_status, changed_by, changed_at)
  select g.id, 'on_duty', 'resigned', null, pg_temp.pht_noon(2) from t_g g where g.n between 80 and 81;
insert into public.roster_import_runs (run_day, started_at, finished_at) values ((select d from t_run) + 2, pg_temp.pht_noon(2) - interval '1 hour', pg_temp.pht_noon(2) + interval '1 hour');
insert into public.guard_movement_reports (guard_id, movement_type, detachment_id, effective_date, submitted_by, review_status, reviewed_at, applied_to_status, created_at)
  values (pg_temp.gid(81), 'on_sick_leave', pg_temp.b1(), (select d from t_run), pg_temp.person(), 'acknowledged', pg_temp.pht_noon(2), true, pg_temp.pht_noon(2));
insert into public.roster_import_movements (movement_id, run_id, run_day, created_at, import_effective_date)
  select r.id, null, (select d from t_run) + 2, r.created_at, (select d from t_run) from public.guard_movement_reports r where r.guard_id = pg_temp.gid(81);
-- the migration's statement, verbatim (guarded by reseed-keeps-newer-app-status-body-parity.test.ts)
INSERT INTO public.roster_import_status_audit (audit_id, run_id)
SELECT a.id, m.run_id
  FROM public.employees_status_audit a
  JOIN public.guard_movement_reports g ON g.guard_id = a.employee_id
  JOIN public.roster_import_movements m ON m.movement_id = g.id
 WHERE a.changed_by IS NULL
   AND (m.status_audit_id = a.id OR m.created_at = a.changed_at)
ON CONFLICT (audit_id) DO NOTHING;
select is((select count(*)::int from public.roster_import_status_audit w join public.employees_status_audit a on a.id = w.audit_id where a.employee_id = pg_temp.gid(81)), 1, '8 backfill: the row the import filed a movement for (81) is recorded as the import''s');
select is((select count(*)::int from public.roster_import_status_audit w join public.employees_status_audit a on a.id = w.audit_id where a.employee_id = pg_temp.gid(80)), 0, '8 backfill: a no-actor row inside a closed run window with no evidence (80) is not recorded');
insert into t_res select 'dry8d', public._reseed_employees_run(jsonb_build_array(pg_temp.sr(80, 'on_duty'), pg_temp.sr(81, 'on_duty')), false, (select d from t_apply_run));
drop table _roster_in, _prior_code_desired, _movement_targets, _return_targets;
select is((select array_agg(x->>'guard_code') from t_res, jsonb_array_elements(r->'samples'->'app_status_kept') x where k = 'dry8d'), array[(select code from t_g where n = 80)], '8 backfill: only the unrecorded guard (80) is kept as the app has it; the import''s own (81) is not');

-- the migration's in-flight apply guard (R2-B2 / R4-B1), verbatim: a run that began long ago but still touches is alive and refused; one idle for over 6 hours is not
update public.roster_import_runs set started_at = now() - interval '8 hours', last_activity_at = now() - interval '1 hour' where run_id = (select id from t_apply_run);
select throws_ok($pg$ DO $guard$
DECLARE
  v_started timestamptz := clock_timestamp();
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('roster_import_apply'));
  -- Close every run idle for more than 6 hours exactly as begin_roster_import_run does (20261231300000), under the same lock: the old body accepts any unfinished
  -- newest run with no idle cutoff, so a chunk of such a run that waits on this lock must find the run FINISHED when it gets it (its statement reads the run row
  -- with a fresh snapshot and raises 'already finished') instead of writing flips after the backfill with no provenance record.
  UPDATE public.roster_import_runs r
     SET finished_at = greatest(
           r.started_at,
           r.last_activity_at,
           coalesce((SELECT max(m.created_at) FROM public.roster_import_movements m WHERE m.run_id = r.run_id),
                    r.started_at)),
         ok = false,
         closed_stale = true
   WHERE r.finished_at IS NULL
     AND greatest(r.started_at, coalesce(r.last_activity_at, r.started_at)) < v_started - interval '6 hours';
  IF EXISTS (SELECT 1 FROM public.roster_import_runs r WHERE r.finished_at IS NULL AND greatest(r.started_at, coalesce(r.last_activity_at, r.started_at)) >= v_started - interval '6 hours') THEN
    RAISE EXCEPTION '20270117110500: a roster import run is still open (started or touched in the last 6 hours); finish it, then apply this migration again' USING ERRCODE = '55006';
  END IF;
END
$guard$; $pg$, '55006', null, '8 migration guard: an open run started 8 hours ago but touched 1 hour ago is refused');
update public.roster_import_runs set last_activity_at = now() - interval '7 hours' where run_id = (select id from t_apply_run);
select lives_ok($pg$ DO $guard$
DECLARE
  v_started timestamptz := clock_timestamp();
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('roster_import_apply'));
  -- Close every run idle for more than 6 hours exactly as begin_roster_import_run does (20261231300000), under the same lock: the old body accepts any unfinished
  -- newest run with no idle cutoff, so a chunk of such a run that waits on this lock must find the run FINISHED when it gets it (its statement reads the run row
  -- with a fresh snapshot and raises 'already finished') instead of writing flips after the backfill with no provenance record.
  UPDATE public.roster_import_runs r
     SET finished_at = greatest(
           r.started_at,
           r.last_activity_at,
           coalesce((SELECT max(m.created_at) FROM public.roster_import_movements m WHERE m.run_id = r.run_id),
                    r.started_at)),
         ok = false,
         closed_stale = true
   WHERE r.finished_at IS NULL
     AND greatest(r.started_at, coalesce(r.last_activity_at, r.started_at)) < v_started - interval '6 hours';
  IF EXISTS (SELECT 1 FROM public.roster_import_runs r WHERE r.finished_at IS NULL AND greatest(r.started_at, coalesce(r.last_activity_at, r.started_at)) >= v_started - interval '6 hours') THEN
    RAISE EXCEPTION '20270117110500: a roster import run is still open (started or touched in the last 6 hours); finish it, then apply this migration again' USING ERRCODE = '55006';
  END IF;
END
$guard$; $pg$, '8 migration guard: an open run idle for 7 hours does not block');
select is((select array[(finished_at is not null)::text, ok::text, closed_stale::text, (finished_at >= last_activity_at)::text] from public.roster_import_runs where run_id = (select id from t_apply_run)),
  array['true', 'false', 'true', 'true'], '8 migration guard: ... it is closed as failed and stale at or after its last activity (the newest of its touch and its movements), as begin_roster_import_run would, so a waiting old-body chunk is refused');

-- ---- 6. ACL and settings unchanged ----------------------------------------------------------------------------------
select is((select p.prosecdef from pg_proc p where p.oid = 'public._reseed_employees_run(jsonb, boolean, date, bigint)'::regprocedure), true, 'the reseed function is still SECURITY DEFINER');
select is((select array_agg(c order by c) from pg_proc p, unnest(p.proconfig) c where p.oid = 'public._reseed_employees_run(jsonb, boolean, date, bigint)'::regprocedure),
  array['search_path=public', 'statement_timeout=600s'], 'both SET clauses (search_path, statement_timeout) are still pinned');
select is((select array_agg(a::text order by a::text) from pg_proc p, unnest(p.proacl) a where p.oid = 'public._reseed_employees_run(jsonb, boolean, date, bigint)'::regprocedure),
  array['postgres=X/postgres', 'service_role=X/postgres'], 'the reseed function ACL is exactly postgres + service_role');
select is(has_function_privilege('service_role', 'public._reseed_employees_run(jsonb, boolean, date, bigint)', 'execute'), true, 'service_role can run the reseed function');
select is(has_function_privilege('anon', 'public._reseed_employees_run(jsonb, boolean, date, bigint)', 'execute'), false, 'anon cannot run the reseed function');
select is(has_function_privilege('authenticated', 'public._reseed_employees_run(jsonb, boolean, date, bigint)', 'execute'), false, 'authenticated cannot run the reseed function');
select is(has_function_privilege('public', 'public._reseed_employees_run(jsonb, boolean, date, bigint)', 'execute'), false, 'PUBLIC cannot run the reseed function');
select ok((select p.prosrc like '%eaglewatch.return_audit_id%' and p.prosrc like '%_return_targets%' from pg_proc p where p.oid = 'public._reseed_employees_run(jsonb, boolean, date, bigint)'::regprocedure),
  'the reseed function carries the return filing');
select ok((select p.prosrc like '%v_flip_at := clock_timestamp()%' and p.prosrc like '%changed_at = v_flip_at%' from pg_proc p where p.oid = 'public._reseed_employees_run(jsonb, boolean, date, bigint)'::regprocedure),
  'the reseed function stamps its flips and filings after the lock (v_flip_at)');
select ok((select p.prosrc like '%Auto-filed by roster reseed%' and p.prosrc like '%00000000-0000-0000-0000-0000000005a5%' from pg_proc p where p.oid = 'public._reseed_employees_run(jsonb, boolean, date, bigint)'::regprocedure),
  'the reseed function still files as the system actor with the provenance prefix');
select is((select count(*)::int from pg_proc p where p.proname = '_reseed_employees_run' and p.pronamespace = 'public'::regnamespace), 1, 'there is still exactly one _reseed_employees_run');

select * from finish();
rollback;
