-- A DAR shift counts its scheduled hours; extra time counts only with an acknowledged Beyond 12 report
-- (20270315110000_dar_scheduled_hours, ..110100_..recount). hours_worked = clock hours, hours_rendered = counted hours.
-- Acknowledge and reopen go through the real RPCs as signed-in admins. Synthetic data only; all rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(40);

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('b5c40000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.d(n int) returns uuid language sql immutable as $$ select ('d5c40000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.g(n int) returns uuid language sql immutable as $$ select ('a5c40000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.r(n int) returns uuid language sql immutable as $$ select ('e5c40000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.row_of(p_guard int, p_site int, p_date date, p_shift text, p_in timestamptz, p_out timestamptz) returns public.dar_entries language sql as $$
  select jsonb_populate_record(null::public.dar_entries, jsonb_build_object(
    'id', gen_random_uuid(), 'detachment_id', pg_temp.d(p_site), 'work_date', p_date, 'shift', p_shift, 'guard_id', pg_temp.g(p_guard),
    'status_code', 'present', 'draft_or_submitted', 'submitted', 'time_from_schedule', false, 'time_in', p_in, 'time_out', p_out))
$$;
-- A DAR save (and a re-save) of one line.
create function pg_temp.line(p_guard int, p_site int, p_date date, p_shift text, p_in timestamptz, p_out timestamptz) returns void language sql as $$
  select public.dar_apply_entry_to_dtr(pg_temp.row_of(p_guard, p_site, p_date, p_shift, p_in, p_out))
$$;
-- The usual day shift of these tests: 05:24-18:10, 12.77 h on duty.
create function pg_temp.day_line(p_guard int, p_site int, p_date date) returns void language sql as $$
  select pg_temp.line(p_guard, p_site, p_date, 'DS', (p_date + time '05:24') at time zone 'Asia/Manila', (p_date + time '18:10') at time zone 'Asia/Manila')
$$;
create function pg_temp.cell(p_guard int, p_date date) returns public.dtr_entries language sql as $$
  select c from public.dtr_entries c where c.guard_id = pg_temp.g(p_guard) and c.work_date = p_date
$$;
create function pg_temp.counted(p_guard int, p_date date) returns numeric language sql as $$ select (pg_temp.cell(p_guard, p_date)).hours_rendered $$;
-- A FINAL supervisor report of p_extra minutes past the end of regular duty.
create function pg_temp.report(n int, p_guard int, p_site int, p_date date, p_shift text, p_extra int) returns void language sql as $$
  insert into public.beyond_12_hours (id, guard_id, submitted_by, detachment_id, report_type, incident_date, shift, regular_end_at, time_out_at, reason, stage, filed_via)
  values (pg_temp.r(n), pg_temp.g(p_guard), pg_temp.u(3), pg_temp.d(p_site), 'beyond_12_hours', p_date, p_shift,
          (p_date + time '17:00') at time zone 'Asia/Manila', (p_date + time '17:00' + make_interval(mins => p_extra)) at time zone 'Asia/Manila', 'pgtap', 'final', 'supervisor')
$$;
create function pg_temp.ack(n int, p_dept text) returns text language plpgsql as $$
declare
  v_id uuid := pg_temp.r(n);
  v_ts timestamptz;
  v jsonb;
begin
  select updated_at into v_ts from public.beyond_12_hours where id = v_id;
  perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(case p_dept when 'deployment' then 1 else 2 end), 'role', 'authenticated')::text, true);
  set local role authenticated;
  v := public.beyond12_acknowledge(v_id, p_dept, v_ts);
  reset role;
  perform set_config('request.jwt.claims', '', true);
  return v ->> 'status';
end $$;
create function pg_temp.ack_both(n int) returns void language sql as $$ select pg_temp.ack(n, 'deployment'); select pg_temp.ack(n, 'manhour'); $$;
create function pg_temp.reopen(n int) returns text language plpgsql as $$
declare
  v_id uuid := pg_temp.r(n);
  v jsonb;
begin
  perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(1), 'role', 'authenticated')::text, true);
  set local role authenticated;
  v := public.beyond12_reopen(v_id, 'pgtap reopen');
  reset role;
  perform set_config('request.jwt.claims', '', true);
  return v ->> 'status';
end $$;

insert into auth.users (id, email, aud, role)
select pg_temp.u(n), 'pgtap-sched-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 3) n;
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['deployment'] where id = pg_temp.u(1);
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['manhour'] where id = pg_temp.u(2);

-- August 2026 is a closed pay period of the batch; September has none.
insert into public.payroll_batches (id, batch_number, start_day, end_day, receive_hours_day, release_pay_day) values
  ('c5c40000-0000-4000-8000-000000000001', 9941, 1, 31, 1, 1);
insert into public.payroll_periods (period_code, start_date, end_date, batch_id, status) values
  ('ZZ-SH-closed', '2026-08-01', '2026-08-31', 'c5c40000-0000-4000-8000-000000000001', 'closed');
-- sites 1 and 4: 12 h permanent IDOF; site 2: none. All DAR-owned from 2026-01-01.
insert into public.detachments (id, name, area, city, start_date, is_dar_enabled, dar_owns_hours_from, batch_id)
select pg_temp.d(n), 'ZZ SH Site ' || n, 'NCR', 'Test', date '2025-01-01', true, date '2026-01-01', 'c5c40000-0000-4000-8000-000000000001'::uuid from (values (1), (2), (4)) s(n);
insert into public.idof_entries (detachment_id, request_type, shift, post_type, start_date, hours_per_day,
  sun_ds_count, mon_ds_count, tue_ds_count, wed_ds_count, thu_ds_count, fri_ds_count, sat_ds_count,
  sun_ns_count, mon_ns_count, tue_ns_count, wed_ns_count, thu_ns_count, fri_ns_count, sat_ns_count)
select pg_temp.d(n), 'increase', 'day', 'permanent', date '2025-01-01', 12, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9 from (values (1), (4)) s(n);
insert into public.employees (id, employee_type, status, full_name)
select pg_temp.g(n), 'guard', 'on_duty', 'ZZ SH Guard ' || n from generate_series(1, 20) n;

-- 1. FAILS IF a DAR shift is paid its clock hours instead of the scheduled ones
select pg_temp.day_line(1, 1, '2026-09-01');
select is((pg_temp.cell(1, '2026-09-01')).hours_worked, 12.77::numeric, 'hours_worked keeps the clock hours');
select is(pg_temp.counted(1, '2026-09-01'), 12::numeric, 'hours_rendered counts the scheduled 12 h');
select is((pg_temp.cell(1, '2026-09-01')).is_extension, true, 'is_extension is still judged from the clock');
-- FAILS IF the cap lights the cell up as "needs attention"
select is((pg_temp.cell(1, '2026-09-01')).flag_type, 'extension', 'the cell is an extension, not a mismatch');
-- FAILS IF the office's confirm shows clock hours instead of what pay would count
select is((public.dar__apply_preview(pg_temp.row_of(1, 1, '2026-09-01', 'DS', '2026-09-01 05:24+08', '2026-09-01 18:10+08')) ->> 'hours')::numeric, 12::numeric,
  'the preview shows the counted hours');

-- 2. FAILS IF the cap rounds a short shift up to the schedule
select pg_temp.line(2, 1, '2026-09-01', 'DS', '2026-09-01 06:00+08', '2026-09-01 17:00+08');
select is((select (c.hours_rendered, c.is_undertime)::text from pg_temp.cell(2, '2026-09-01') c), '(11.00,t)', 'a short shift keeps its clock hours and stays undertime');

-- 3. FAILS IF a site with no schedule on file loses hours
select pg_temp.day_line(3, 2, '2026-09-01');
select is(pg_temp.counted(3, '2026-09-01'), 12.77::numeric, 'no IDOF hours: counted = clock');

-- 4. night shift across midnight, 13.5 h on duty
select pg_temp.line(4, 1, '2026-09-02', 'NS', '2026-09-02 18:00+08', '2026-09-03 07:30+08');
select pg_temp.report(1, 4, 1, '2026-09-02', 'night', 60);
select pg_temp.ack(1, 'deployment');
-- FAILS IF one department alone can add paid hours
select is(pg_temp.counted(4, '2026-09-02'), 12::numeric, 'one acknowledgement adds nothing');
select pg_temp.ack(1, 'manhour');
-- FAILS IF an approved extension is never paid (or the signed-in approver is refused by the internal functions)
select is(pg_temp.counted(4, '2026-09-02'), 13::numeric, 'both acknowledgements add the approved hour');
select pg_temp.reopen(1);
-- FAILS IF a withdrawn approval stays paid
select is(pg_temp.counted(4, '2026-09-02'), 12::numeric, 'a reopen takes the extra off');
update public.beyond_12_hours set time_out_at = regular_end_at + interval '4 hours' where id = pg_temp.r(1);
select pg_temp.ack_both(1);
-- FAILS IF a report longer than the time on duty pays hours the DAR never shows
select is(pg_temp.counted(4, '2026-09-02'), 13.5::numeric, 'approved extra never goes above the clock');

-- 5. FAILS IF an acknowledgement changes a closed pay period
select pg_temp.day_line(5, 1, '2026-08-10');
select pg_temp.report(2, 5, 1, '2026-08-10', 'day', 60);
select pg_temp.ack_both(2);
select is((pg_temp.counted(5, '2026-08-10'), (select review_status from public.beyond_12_hours where id = pg_temp.r(2)))::text, '(12.00,acknowledged)',
  'closed pay period: acknowledged, hours unchanged');

-- 6. FAILS IF a report for another date, site or shift adds hours
select pg_temp.day_line(6, 1, '2026-09-04');
select pg_temp.report(3, 6, 1, '2026-09-05', 'day', 30);
select pg_temp.report(4, 6, 2, '2026-09-04', 'day', 30);
select pg_temp.report(5, 6, 1, '2026-09-04', 'night', 30);
select pg_temp.ack_both(3);
select pg_temp.ack_both(4);
select pg_temp.ack_both(5);
select is((pg_temp.counted(6, '2026-09-04'), (select count(*) from public.beyond_12_hours where guard_id = pg_temp.g(6) and review_status = 'acknowledged'))::text, '(12.00,3)',
  'another date, site or shift adds nothing');

-- 7. FAILS IF an acknowledgement overwrites a hand correction
select pg_temp.day_line(7, 1, '2026-09-06');
update public.dtr_entries set hours_rendered = 10, manually_edited_at = now(), manually_edited_by = pg_temp.u(1) where guard_id = pg_temp.g(7) and work_date = '2026-09-06';
select pg_temp.report(6, 7, 1, '2026-09-06', 'day', 60);
select pg_temp.ack_both(6);
select is((pg_temp.counted(7, '2026-09-06'), (select review_status from public.beyond_12_hours where id = pg_temp.r(6)))::text, '(10.00,acknowledged)', 'a hand-edited cell is not touched');

-- 8. the confirmation tick
select pg_temp.day_line(8, 1, '2026-09-07');
update public.dtr_entries set confirmed_by = pg_temp.u(1), confirmed_at = now() where guard_id = pg_temp.g(8) and work_date = '2026-09-07';
select pg_temp.report(7, 8, 1, '2026-09-07', 'day', 30);
select pg_temp.ack_both(7);
-- FAILS IF a tick given on the old hours survives a change of hours
select is((select (c.hours_rendered, c.confirmed_at is null)::text from pg_temp.cell(8, '2026-09-07') c), '(12.50,t)', 'new hours clear the confirmation');
update public.dtr_entries set confirmed_by = pg_temp.u(1), confirmed_at = now() where guard_id = pg_temp.g(8) and work_date = '2026-09-07';
select pg_temp.day_line(8, 1, '2026-09-07');
-- FAILS IF re-saving the DAR drops the approved extra or the confirmation
select is((select (c.hours_rendered, c.confirmed_at is null)::text from pg_temp.cell(8, '2026-09-07') c), '(12.50,f)', 're-saving the same times keeps the extra and the tick');

-- 8b. a report with no recalled guard (#524), filed as Final through the real RPC
create function pg_temp.file_no_recall(n int, p_guard int, p_site int, p_date date) returns text language plpgsql as $$
declare
  v_site uuid := pg_temp.d(p_site);
  v_sub uuid := pg_temp.r(n);
  v_report jsonb := jsonb_build_object('report_type', 'beyond_12_hours', 'guard_id', pg_temp.g(p_guard), 'incident_date', p_date, 'shift', 'day',
    'post_assigned', 'ZZ SH post', 'reason', 'Client asked the guard to stay', 'hazard_pay', false,
    'regular_end_at', (p_date + time '17:00') at time zone 'Asia/Manila', 'time_out_at', (p_date + time '17:30') at time zone 'Asia/Manila');
  v jsonb;
begin
  perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(1), 'role', 'authenticated')::text, true);
  set local role authenticated;
  v := public.beyond12_file(v_site, v_report, 'final', v_sub);
  reset role;
  perform set_config('request.jwt.claims', '', true);
  -- give it the id pg_temp.ack reads
  update public.beyond_12_hours set id = v_sub where client_submission_id = v_sub;
  return v ->> 'status';
end $$;
select pg_temp.day_line(19, 1, '2026-09-15');
select is(pg_temp.file_no_recall(120, 19, 1, '2026-09-15'), 'created', 'a Final with no recalled guard is filed');
select pg_temp.ack_both(120);
-- FAILS IF approved extra time is only counted when a replacement guard is on the report
select is(pg_temp.counted(19, '2026-09-15'), 12.50::numeric, 'both acknowledgements count the extra time of a report with no recalled guard');

-- 9. recalculate after an IDOF correction (12 h -> 8 h); 2026-08-11 is closed
select pg_temp.day_line(9, 4, '2026-09-08');
select pg_temp.day_line(9, 4, '2026-08-11');
update public.idof_entries set hours_per_day = 8 where detachment_id = pg_temp.d(4);
select * into temp pgtap_recalc from public.recalc_deviations_for_detachment(pg_temp.d(4), '2026-08-01', '2026-09-30');
-- FAILS IF a corrected IDOF leaves the old cap, or is_extension is judged from the capped hours (a false "mismatch")
select is((select (c.hours_rendered, c.is_extension, c.flag_type)::text from pg_temp.cell(9, '2026-09-08') c), '(8.00,t,extension)', 'recalculate re-counts the DAR cell');
-- FAILS IF recalculate changes closed pay
select is(pg_temp.counted(9, '2026-08-11'), 12::numeric, 'recalculate leaves a closed day');

-- 10. FAILS IF a session can re-count a cell, or read any guard's approved hours, by calling the internals
select ok(not has_function_privilege('authenticated', 'public.dar__credited_hours(uuid,uuid,date,text,numeric)', 'execute')
  and not has_function_privilege('authenticated', 'public.dar__recredit_cell(uuid,date,uuid,text,boolean)', 'execute'), 'deny: authenticated cannot execute the internals');
select ok(not has_function_privilege('anon', 'public.dar__credited_hours(uuid,uuid,date,text,numeric)', 'execute')
  and not has_function_privilege('anon', 'public.dar__recredit_cell(uuid,date,uuid,text,boolean)', 'execute'), 'deny: anon cannot execute the internals');

-- 11. the recount of the past. The block below is a COPY of the DO block in 20270315110100 (a pgTAP file cannot include a migration).
select pg_temp.day_line(10, 1, '2026-08-12');
select pg_temp.day_line(11, 1, '2025-12-15');
select pg_temp.day_line(12, 1, '2026-08-13');
update public.dtr_entries set hours_rendered = hours_worked where guard_id in (pg_temp.g(10), pg_temp.g(11), pg_temp.g(12));
update public.dtr_entries set manually_edited_at = now(), manually_edited_by = pg_temp.u(1) where guard_id = pg_temp.g(12);
DO $recount$
DECLARE
  v_cell record;
  v_days jsonb;
BEGIN
  SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.work_date, x.guard_id), '[]') INTO v_days FROM (
    SELECT c.guard_id, c.work_date, c.detachment_id, c.shift FROM public.dtr_entries c
     WHERE c.source = 'dar' AND c.status = 'present' AND c.manually_edited_at IS NULL AND c.time_in IS NOT NULL AND c.time_out IS NOT NULL
       AND public.dar_owns_hours(c.detachment_id, c.work_date)
       AND c.hours_rendered > public.dar__credited_hours(c.guard_id, c.detachment_id, c.work_date, c.shift, c.hours_worked)) x;
  FOR v_cell IN SELECT * FROM jsonb_to_recordset(v_days) AS t(guard_id uuid, work_date date) LOOP
    PERFORM public.dar_claim_lock(v_cell.guard_id, v_cell.work_date);
  END LOOP;
  FOR v_cell IN SELECT * FROM jsonb_to_recordset(v_days) AS t(guard_id uuid, work_date date, detachment_id uuid, shift text) LOOP
    PERFORM public.dar__recredit_cell(v_cell.guard_id, v_cell.work_date, v_cell.detachment_id, v_cell.shift, true);
  END LOOP;
END
$recount$;
-- FAILS IF past over-counted shifts in a closed period stay over-counted
select is(pg_temp.counted(10, '2026-08-12'), 12::numeric, 'an owned cell in a closed period is corrected');
-- FAILS IF the recount rewrites dates the DAR does not own, or a hand correction
select is(pg_temp.counted(11, '2025-12-15'), 12.77::numeric, 'a date the DAR does not own is left alone');
select is(pg_temp.counted(12, '2026-08-13'), 12.77::numeric, 'a hand-edited cell is left alone');

-- 12. FAILS IF capping a cell saved before its site had a schedule turns it into a "needs attention" mismatch
insert into public.idof_entries (detachment_id, request_type, shift, post_type, start_date, hours_per_day,
  sun_ds_count, mon_ds_count, tue_ds_count, wed_ds_count, thu_ds_count, fri_ds_count, sat_ds_count)
values (pg_temp.d(2), 'increase', 'day', 'permanent', date '2025-01-01', 12, 9, 9, 9, 9, 9, 9, 9);
select public.dar__recredit_cell(pg_temp.g(3), '2026-09-01', pg_temp.d(2), 'DS');
select is((select (c.hours_rendered, c.is_extension, c.flag_type)::text from pg_temp.cell(3, '2026-09-01') c), '(12.00,t,extension)', 'a re-counted cell is an extension, not a mismatch');

-- 13. a date the DAR does not own (site 1 owns from 2026-01-01): the DAR saves and re-counts nothing there
insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered)
values (pg_temp.g(13), pg_temp.u(3), pg_temp.d(1), 'DS', 'end', '2025-12-10 19:00+08', 12);
select pg_temp.line(13, 1, '2025-12-10', 'DS', '2025-12-10 07:00+08', null);
select * into temp pgtap_recalc_unowned from public.recalc_deviations_for_detachment(pg_temp.d(1), '2025-12-10', '2025-12-10');
-- FAILS IF recalculate erases the sound-off hours of a day the DAR does not own (no clock hours to re-count from)
select is((select (c.source, c.hours_worked, c.hours_rendered)::text from pg_temp.cell(13, '2025-12-10') c), '(dar,,12.00)', 'recalculate keeps sound-off hours on a date the DAR does not own');
select pg_temp.day_line(14, 1, '2025-12-11');
-- FAILS IF the cap applies on a date the DAR does not own
select is(pg_temp.counted(14, '2025-12-11'), 12.77::numeric, 'a date the DAR does not own is not capped');

-- 14. a report re-counts only its own site and shift; site 5: the schedule is corrected (12 h -> 8 h) with no Recalculate
insert into public.detachments (id, name, area, city, start_date, is_dar_enabled, dar_owns_hours_from, batch_id)
values (pg_temp.d(5), 'ZZ SH Site 5', 'NCR', 'Test', date '2025-01-01', true, date '2026-01-01', 'c5c40000-0000-4000-8000-000000000001');
insert into public.idof_entries (detachment_id, request_type, shift, post_type, start_date, hours_per_day,
  sun_ds_count, mon_ds_count, tue_ds_count, wed_ds_count, thu_ds_count, fri_ds_count, sat_ds_count)
values (pg_temp.d(5), 'increase', 'day', 'permanent', date '2025-01-01', 12, 9, 9, 9, 9, 9, 9, 9);
select pg_temp.day_line(15, 5, '2026-09-09');
update public.idof_entries set hours_per_day = 8 where detachment_id = pg_temp.d(5);
select pg_temp.report(8, 15, 5, '2026-09-09', 'night', 30);
select pg_temp.report(9, 15, 2, '2026-09-09', 'day', 30);
select pg_temp.ack_both(8);
select pg_temp.ack_both(9);
-- FAILS IF acknowledging another shift's or site's report re-counts (and cuts) this shift
select is(pg_temp.counted(15, '2026-09-09'), 12::numeric, 'a report of another shift or site leaves the cell alone');
select pg_temp.report(10, 15, 5, '2026-09-09', 'day', 60);
select pg_temp.ack_both(10);
-- FAILS IF the site and shift check also refuses the cell's own report
select is(pg_temp.counted(15, '2026-09-09'), 9::numeric, 'the cell''s own report re-counts it');

-- 15. an unchanged re-save in a closed period (guard 5: counted 12, extra hour acknowledged after the close)
select pg_temp.day_line(5, 1, '2026-08-10');
-- FAILS IF re-saving an unchanged line changes closed pay
select is(pg_temp.counted(5, '2026-08-10'), 12::numeric, 're-saving the same line in a closed period keeps its counted hours');
select pg_temp.line(5, 1, '2026-08-10', 'DS', '2026-08-10 05:24+08', '2026-08-10 18:40+08');
-- FAILS IF that keep also freezes a line whose times were changed
select is(pg_temp.counted(5, '2026-08-10'), 13::numeric, 'a changed line in a closed period is counted by the rule');

-- 16. a closed-pay hold: guard 16's day is on a sound-off at site 2; site 1's DAR line (05:00-19:00) is held
create function pg_temp.hold(p_guard int) returns jsonb language plpgsql as $$
declare
  v_guard uuid := pg_temp.g(p_guard);
  v jsonb;
begin
  perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(2), 'role', 'authenticated')::text, true);
  set local role authenticated;
  select to_jsonb(x) into v from public.dar_closed_cell_holds() x where x.guard_id = v_guard;
  reset role;
  perform set_config('request.jwt.claims', '', true);
  return v;
end $$;
create function pg_temp.count_at_b(p_hold jsonb) returns text language plpgsql as $$
declare
  v_sites uuid[] := array[pg_temp.d(1), pg_temp.d(2)];
begin
  perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(2), 'role', 'authenticated')::text, true);
  set local role authenticated;
  perform public.dar_resolve_closed_cell_hold((p_hold ->> 'id')::uuid, 'count_at_attempt', p_hold ->> 'token', v_sites);
  reset role;
  perform set_config('request.jwt.claims', '', true);
  return 'ok';
exception when others then
  return sqlstate;
end $$;
insert into public.detachment_posts (id, detachment_id, post_code, post_name, display_order) values (pg_temp.r(100), pg_temp.d(1), 'ZS', 'ZZ SH post', 1);
insert into public.dtr_entries (guard_id, detachment_id, work_date, status, source, hours_worked, hours_rendered)
values (pg_temp.g(16), pg_temp.d(2), '2026-08-20', 'present', 'soundoff', 12, 12);
insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, time_in, time_out, status_code, draft_or_submitted)
values (pg_temp.r(101), pg_temp.d(1), pg_temp.r(100), '2026-08-20', 'DS', pg_temp.g(16), '2026-08-20 05:00+08', '2026-08-20 19:00+08', 'present', 'submitted');
select pg_temp.hold(16) as h into temp pgtap_hold;
select is((select (h -> 'count_result' ->> 'hours')::numeric from pgtap_hold), 12::numeric, 'the hold previews the capped hours');
select pg_temp.report(11, 16, 1, '2026-08-20', 'day', 120);
select pg_temp.ack_both(11);
-- FAILS IF a confirmation given on a 12 h preview writes 14 h into closed pay
select is((select pg_temp.count_at_b(h) from pgtap_hold), 'EWT01', 'an approval after the preview refuses the old confirmation');
select is((pg_temp.cell(16, '2026-08-20')).detachment_id, pg_temp.d(2), 'the refused confirmation moved nothing');
-- FAILS IF the hold can no longer be confirmed at all
select is((select (pg_temp.count_at_b(pg_temp.hold(16)), pg_temp.counted(16, '2026-08-20'))::text), '(ok,14.00)', 'a fresh confirmation counts what it previews');

-- 16b. the schedule changes AFTER the token check and before the apply: a test-only trigger lowers the IDOF (12 h -> 8 h) as the hold is stamped
create function pg_temp.lower_idof() returns trigger language plpgsql as $$
begin
  update public.idof_entries set hours_per_day = 8 where detachment_id = new.attempt_detachment_id;
  return new;
end $$;
insert into public.dtr_entries (guard_id, detachment_id, work_date, status, source, hours_worked, hours_rendered)
values (pg_temp.g(18), pg_temp.d(2), '2026-08-21', 'present', 'soundoff', 12, 12);
insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, time_in, time_out, status_code, draft_or_submitted)
values (pg_temp.r(103), pg_temp.d(1), pg_temp.r(100), '2026-08-21', 'DS', pg_temp.g(18), '2026-08-21 05:00+08', '2026-08-21 19:00+08', 'present', 'submitted');
create trigger pgtap_lower_idof before update of outcome on public.dtr_source_conflicts for each row execute function pg_temp.lower_idof();
-- FAILS IF an IDOF change committing mid-confirmation writes other closed pay than the office confirmed
select is((select pg_temp.count_at_b(pg_temp.hold(18))), 'EWT01', 'a schedule change during the confirmation refuses it');
drop trigger pgtap_lower_idof on public.dtr_source_conflicts;
-- FAILS IF that refusal leaves part of the confirmation behind (cell moved, hold closed, or an audit row)
select is((select ((pg_temp.cell(18, '2026-08-21')).detachment_id = pg_temp.d(2), pg_temp.counted(18, '2026-08-21'), x.resolved_at is null, x.outcome is null,
    (select count(*) from public.audit_log a where a.resource_id = x.id::text))::text
  from public.dtr_source_conflicts x where x.guard_id = pg_temp.g(18) and x.resolution = 'held_closed_period'), '(t,12.00,t,t,0)', 'the refused confirmation left the cell, the hold and the audit log alone');

-- 17. the DMC resolution snapshot of a capped cell (13 h on duty, 12 counted)
create function pg_temp.keep_dar(p_guard int, p_date date) returns text language plpgsql as $$
declare
  v_guard uuid := pg_temp.g(p_guard);
  v_site  uuid := pg_temp.d(1);
  v_actor uuid := pg_temp.u(2);
  v_line  uuid;
  v_tok   jsonb;
begin
  select jsonb_build_object('cell_updated_at', c.updated_at, 'start_at', s.start_at, 'end_at', s.end_at, 'is_day_off', s.is_day_off, 'hours', s.hours_rendered) into v_tok
    from public.dtr_entries c, public.soundoff_sessions_for(array[v_site], p_date, p_date) s
   where c.guard_id = v_guard and c.work_date = p_date and s.guard_id = v_guard;
  select e.id into v_line from public.dar_entries e where e.guard_id = v_guard and e.work_date = p_date;
  set local role service_role;
  perform public.resolve_dtr_conflict(v_guard, p_date, v_site, v_line, 'keep_dar', v_actor, v_tok, null);
  reset role;
  return 'ok';
exception when others then
  return sqlstate || ' ' || sqlerrm;
end $$;
insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, time_in, time_out, status_code, draft_or_submitted)
values (pg_temp.r(102), pg_temp.d(1), pg_temp.r(100), '2026-09-14', 'DS', pg_temp.g(17), '2026-09-14 05:00+08', '2026-09-14 18:00+08', 'present', 'submitted');
insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values
  (pg_temp.g(17), pg_temp.u(3), pg_temp.d(1), 'DS', 'start', '2026-09-14 05:00+08', null), (pg_temp.g(17), pg_temp.u(3), pg_temp.d(1), 'DS', 'end', '2026-09-14 18:00+08', 13);
select is(pg_temp.keep_dar(17, '2026-09-14'), 'ok', 'keep the DAR on a capped cell');
-- FAILS IF the snapshot holds the capped hours: the DMC compares the time on duty, so the kept conflict would open again
select is((select (x.dar_snapshot ->> 'hours')::numeric from public.dtr_conflict_resolutions x where x.guard_id = pg_temp.g(17)), 13::numeric,
  'the snapshot holds the time on duty');

select * from finish();
rollback;
