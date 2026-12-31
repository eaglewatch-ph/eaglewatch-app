-- EW #699 PR 1: who gets a line, Dec 1-15 2026 (timesheet_roster in supabase/migrations/20270402100100_timesheet_reads.sql).
-- Catches: a day that should show "?" shows nothing (a gap hidden from the SA), or a guard shows at a store they were not at. Synthetic; rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select * from no_plan();

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('69903000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;

set local session_replication_role = replica;
-- stores A=1 B=2 C=3 D=4 (closed on the 10th) E=5
insert into public.detachments (id, name, area, city, status, end_date)
select pg_temp.u(n), 'pgTAP TR ' || chr(64 + n), 'NCR', 'Pgtap City', case n when 4 then 'terminated' else 'operational' end, case n when 4 then date '2026-12-10' end
  from generate_series(1, 5) n;
-- guard n is at store det (their record now)
insert into public.employees (id, employee_type, full_name, detachment_id, status, start_date)
select pg_temp.u(100 + n), 'guard', 'TR Guard ' || n, pg_temp.u(det), st, started
  from (values (1, 1, 'on_duty', date '2026-01-05'), (2, 2, 'on_duty', date '2026-01-05'), (3, 1, 'on_duty', null), (4, 2, 'borrowed', null),
               (5, null, 'on_duty', null), (6, 3, 'on_duty', null), (7, null, 'on_duty', null), (8, 1, 'on_duty', date '2026-12-12'),
               (9, null, 'resigned', date '2026-01-05'), (10, 1, 'on_duty', date '2026-12-06'), (11, 4, 'on_duty', date '2026-01-05'),
               (12, 3, 'on_duty', null), (13, 1, 'on_duty', null), (14, null, 'on_duty', null), (15, 1, 'on_duty', null), (16, null, 'on_duty', null)) v(n, det, st, started);
insert into public.employee_employment_episodes (employee_id, start_date, end_date, exit_reason, detachment_id, source)
values (pg_temp.u(108), '2026-01-05', '2026-12-05', 'resigned', pg_temp.u(1), 'movement'), (pg_temp.u(108), '2026-12-12', null, null, null, 'movement'),
       (pg_temp.u(109), '2026-01-05', '2026-12-08', 'resigned', pg_temp.u(1), 'movement'),
       -- the bulk import's placeholder exit date is not a date
       (pg_temp.u(101), '2025-01-01', '2026-05-27', 'resigned', pg_temp.u(2), 'xls_import');
-- moves: transfers, then loans (returned on the 10th)
insert into public.guard_movement_reports (id, submitted_by, guard_id, movement_type, effective_date, prior_detachment_id, detachment_id, borrowed_to_detachment_id, applied_to_status, returned_at, return_status_audit_id)
select pg_temp.u(500 + m), pg_temp.u(900), pg_temp.u(100 + g), t, d, pg_temp.u(a), pg_temp.u(coalesce(b, a)), pg_temp.u(loan), ok, ret, audit
  from (values
    (1, 2, 'assignment_order', date '2026-12-08', 1, 2, null::int, true, null::timestamptz, null::bigint),
    (3, 3, 'on_duty_borrowed', date '2026-12-05', 1, null, 2, true, timestamptz '2026-12-10 09:00+08', 990003),
    (4, 4, 'on_duty_borrowed', date '2026-12-05', 1, null, 2, true, timestamptz '2026-12-10 09:00+08', null),
    (5, 5, 'on_duty_borrowed', date '2026-12-05', 1, null, 2, true, timestamptz '2026-12-10 09:00+08', 990005),
    (6, 6, 'on_duty_borrowed', date '2026-12-05', 1, null, 2, true, timestamptz '2026-12-10 09:00+08', 990006),
    (16, 6, 'assignment_order', date '2026-12-14', null, 3, null, true, null, null),
    (7, 7, 'on_duty_borrowed', date '2026-12-05', 1, null, 2, true, timestamptz '2026-12-10 09:00+08', 990007),
    (12, 12, 'assignment_order', date '2026-12-08', 1, 2, null, true, null, null),
    (15, 15, 'assignment_order', date '2026-12-08', 1, 2, null, false, null, null)
  ) v(m, g, t, d, a, b, loan, ok, ret, audit);
insert into public.employees_status_audit (id, employee_id, old_status, new_status, changed_at)
select i, pg_temp.u(100 + g), 'borrowed', 'on_duty', '2026-12-10 09:00+08' from (values (990003, 3), (990005, 5), (990006, 6), (990007, 7)) v(i, g);
-- where each return went: guard 3 back to A; 5 and 6 to no store (A was closed); guard 7 has no history row, only A's closure
insert into public.employee_edit_history (employee_id, op, changed_at, actor_source, changes, bookkeeping)
select pg_temp.u(100 + g), 'update', '2026-12-10 09:00:01+08', 'system',
       jsonb_build_object('status', jsonb_build_object('old', 'borrowed', 'new', 'on_duty'), 'detachment_id', jsonb_build_object('old', pg_temp.u(2), 'new', pg_temp.u(a))), false
  from (values (3, 1), (5, null::int), (6, null)) v(g, a);
insert into public.detachment_closures (detachment_id, closed_from, closed_to, batch_id) values (pg_temp.u(1), '2026-12-09', '2026-12-11', gen_random_uuid());
insert into public.dtr_entries (guard_id, detachment_id, work_date, status, shift, hours_worked) values (pg_temp.u(113), pg_temp.u(5), '2026-12-03', 'present', 'DS', 12);
insert into public.timesheet_guards (detachment_id, guard_id, from_date, to_date, added_by) values (pg_temp.u(5), pg_temp.u(114), '2026-12-03', '2026-12-04', pg_temp.u(900));
insert into public.timesheet_days (detachment_id, guard_id, work_date, kind, how, seen, batch_id, saved_by)
values (pg_temp.u(5), pg_temp.u(116), '2026-12-09', 'day_off', 'filled', '{}', gen_random_uuid(), pg_temp.u(900));
set local session_replication_role = origin;

-- guard 3..7 and 9 were also checked against the closure of A: only guard 7 (no history row) depends on it
create temp table r as
select right(t.guard_id::text, 3)::int - 100 as g,
       string_agg(chr(64 + right(t.detachment_id::text, 3)::int) || ' ' || extract(day from t.from_date) || '-' || extract(day from t.to_date)
                  || case when t.via = 'assigned' then '' else ' ' || t.via end, ', ' order by t.from_date, t.detachment_id) as lines
  from public.timesheet_roster(array(select pg_temp.u(n) from generate_series(1, 5) n), '2026-12-01', '2026-12-15') t
 group by 1;
select is((select lines from r where g = e.g), e.want, e.what)
  from (values
    (1, 'A 1-15', 'never moved (a placeholder exit date is no stint)'),
    (2, 'A 1-7, B 8-15', 'transferred on the 8th'),
    (3, 'A 1-4, B 5-9, A 10-15', 'on loan from the 5th, back on the 10th'),
    (4, 'A 1-4, B 5-15', 'a return that moved nobody: still at B'),
    (5, 'A 1-4, B 5-9', 'back to no store: no line afterwards, though A is open again'),
    (6, 'A 1-4, B 5-9, C 14-15', 'back to no store, moved to C on the 14th'),
    (7, 'A 1-4, B 5-9', 'no history row: A was closed on the return date'),
    (8, 'A 1-5, A 12-15', 'left on the 5th, hired again on the 12th'),
    (9, 'A 1-8', 'resigned, last day the 8th'),
    (10, 'A 6-15', 'hired on the 6th'),
    (11, 'D 1-10', 'store closed on the 10th'),
    (12, 'A 1-7, B 8-15 unclear, C 8-15 unclear', 'the last move says B, the record says C: both ask'),
    (13, 'A 1-15, E 3-3 record', 'a record at a store the guard was never assigned to'),
    (14, 'E 3-4 added', 'added by hand'),
    (15, 'A 1-15', 'a movement that was not applied changes nothing'),
    (16, 'E 9-9 saved', 'a saved day with no span')
  ) e(g, want, what);

select * from finish();
rollback;
