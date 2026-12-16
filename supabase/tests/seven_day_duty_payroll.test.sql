-- Proof for the 7th-Day Duty payroll list (migration 20270227100100_seven_day_payroll_rows.sql), run as the REAL session role. Run by `supabase test db`. Everything rolls back; synthetic fixtures only.
--
-- What each block catches (the production failure):
--   BATCH       two batches with overlapping dates exporting each other's guards.
--   LIVE LINK   a day re-approved by a second decision after a restore listing the old approver or twice; a superseded approval (the day was reopened and is waiting again) still paid.
--   PERIOD      a period of another batch (or a made-up period) producing a list that looks valid.
--   ACCESS      an SA reading the approvals of a site that is not theirs; anon reaching the routine.
-- Users: 1 admin approver (also the first decider) · 2 second approver (the new decider) · 3 SA of site A · 4 SA of site B
begin;
create extension if not exists pgtap with schema extensions;
select plan(11);

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('27400000-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.e(n int) returns uuid language sql immutable as $$ select ('27400000-0000-4000-8000-0000000b' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.d(n int) returns uuid language sql immutable as $$ select ('27400000-0000-4000-8000-0000000d' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.dut(n int) returns uuid language sql immutable as $$ select ('27400000-0000-4000-8000-000000dd' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.sub(n int) returns uuid language sql immutable as $$ select ('27400000-0000-4000-8000-000000ee' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.dec(n int) returns uuid language sql immutable as $$ select ('27400000-0000-4000-8000-000000ff' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.bt(n int) returns uuid language sql immutable as $$ select ('27400000-0000-4000-8000-0000000c' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.pd(n int) returns uuid language sql immutable as $$ select ('27400000-0000-4000-8000-0000000f' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.act(n int) returns void language plpgsql as $$
begin perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(n), 'role', 'authenticated')::text, true); end $$;
-- the rows as "guard by approver" strings, or the SQLSTATE
create function pg_temp.rows(p_batch int, p_period int) returns text language plpgsql as $$
declare v text;
begin
  select coalesce(string_agg(r.guard_name || ' by ' || r.approved_by, ',' order by r.guard_name, r.work_date, r.duty_id), '') into v
    from jsonb_to_recordset(public.seven_day_payroll_rows('mcdonalds', pg_temp.bt(p_batch), pg_temp.pd(p_period))) as r(guard_name text, work_date date, duty_id uuid, approved_by text);
  return v;
exception when others then return sqlstate; end $$;
grant execute on function pg_temp.u(int), pg_temp.e(int), pg_temp.d(int), pg_temp.dut(int), pg_temp.act(int), pg_temp.rows(int, int), pg_temp.bt(int), pg_temp.pd(int) to public;

insert into auth.users (id, email, aud, role) select pg_temp.u(n), 'pgtap-sdp-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 4) n;
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['deployment'], full_name = 'Sample, Approver One' where id = pg_temp.u(1);
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['deployment'], full_name = 'Sample, Approver Two' where id = pg_temp.u(2);
update public.profiles set roles = array['sa', 'supervisor'], status = 'active' where id in (pg_temp.u(3), pg_temp.u(4));
delete from public.admin_section_restrictions where section_key = 'reports-sa' and classification = 'deployment';
insert into public.clients (id, name) values ('27400000-0000-4000-8000-0000000c9001', 'McDonalds');
insert into public.payroll_batches (id, batch_number, start_day, end_day, receive_hours_day, release_pay_day) values
  (pg_temp.bt(1), 9971, 1, 15, 16, 20), (pg_temp.bt(2), 9972, 1, 15, 16, 20);
insert into public.payroll_periods (id, period_code, start_date, end_date, batch_id, status) values
  (pg_temp.pd(1), 'PGTAP-SDP-A', '2027-01-01', '2027-01-15', pg_temp.bt(1), 'open'),
  (pg_temp.pd(2), 'PGTAP-SDP-B', '2027-01-01', '2027-01-15', pg_temp.bt(2), 'open');
insert into public.detachments (id, name, area, city, client_id, start_date, batch_id) values
  (pg_temp.d(1), 'pgTAP SDP A', 'NCR', 'Pgtap City', '27400000-0000-4000-8000-0000000c9001', '2025-01-01', pg_temp.bt(1)),
  (pg_temp.d(2), 'pgTAP SDP B', 'NCR', 'Pgtap City', '27400000-0000-4000-8000-0000000c9001', '2025-01-01', pg_temp.bt(2));
set local session_replication_role = replica;
insert into public.employees (id, employee_type, status, user_id, full_name, linked_user_ids) values
  (pg_temp.e(3), 'sa', 'on_duty', pg_temp.u(3), 'Sample, SA Three', '{}'), (pg_temp.e(4), 'sa', 'on_duty', pg_temp.u(4), 'Sample, SA Four', '{}');
insert into public.employees (id, employee_type, status, full_name, linked_user_ids) values
  (pg_temp.e(21), 'guard', 'on_duty', 'Sample, Guard A', '{}'), (pg_temp.e(22), 'guard', 'on_duty', 'Sample, Guard B', '{}'),
  (pg_temp.e(23), 'guard', 'on_duty', 'Sample, Guard C', '{}'), (pg_temp.e(24), 'guard', 'on_duty', 'Sample, Guard D', '{}');
set local session_replication_role = origin;
insert into public.detachment_supervisors (detachment_id, employee_id, position) values (pg_temp.d(1), pg_temp.e(3), 'Security Assistant'), (pg_temp.d(2), pg_temp.e(4), 'Security Assistant');
-- days: 1 = guard A at site A (batch 1), approved by approver one · 2 = guard B at site B (batch 2), approved · 3 = guard C at A, first approval superseded then approved again by approver two ·
--       4 = guard D at A, its approval superseded (reopened) and waiting again
insert into public.seven_day_duties (id, guard_id, work_date, detachment_id, client_kind, shift, streak_start, streak_bounded, day_number, status, pending_since) values
  (pg_temp.dut(1), pg_temp.e(21), '2027-01-10', pg_temp.d(1), 'mcdonalds', 'DS', '2027-01-04', true, 7, 'approved', null),
  (pg_temp.dut(2), pg_temp.e(22), '2027-01-10', pg_temp.d(2), 'mcdonalds', 'DS', '2027-01-04', true, 7, 'approved', null),
  (pg_temp.dut(3), pg_temp.e(23), '2027-01-10', pg_temp.d(1), 'mcdonalds', 'NS', '2027-01-04', true, 7, 'approved', null),
  (pg_temp.dut(4), pg_temp.e(24), '2027-01-10', pg_temp.d(1), 'mcdonalds', 'DS', '2027-01-04', true, 7, 'for_approval', null);
insert into public.seven_day_submissions (id, reason_preset, reason_text, submitted_by_login, submitted_by_employee, submitted_by_employee_set) values
  (pg_temp.sub(1), 'emergency', 'a valid justification', pg_temp.u(3), pg_temp.e(3), array[pg_temp.e(3)]),
  (pg_temp.sub(2), 'emergency', 'a valid justification', pg_temp.u(4), pg_temp.e(4), array[pg_temp.e(4)]);
insert into public.seven_day_decisions (id, submission_id, outcome, note, decided_by_login, decided_by_employee_set) values
  (pg_temp.dec(1), pg_temp.sub(1), 'approved', null, pg_temp.u(1), '{}'),
  (pg_temp.dec(2), pg_temp.sub(2), 'approved', null, pg_temp.u(1), '{}'),
  (pg_temp.dec(3), pg_temp.sub(1), 'approved', null, pg_temp.u(1), '{}'),
  (pg_temp.dec(4), pg_temp.sub(1), 'approved', null, pg_temp.u(2), '{}'),
  (pg_temp.dec(5), pg_temp.sub(1), 'approved', null, pg_temp.u(1), '{}'),
  (pg_temp.dec(6), pg_temp.sub(1), 'reopened', 'a valid reopen note', pg_temp.u(2), '{}');
insert into public.seven_day_duty_links (duty_id, submission_id, decision_id, work_date, detachment_id_snapshot, detachment_name_snapshot, client_kind_snapshot, day_number_snapshot, streak_start_snapshot, shift_snapshot, superseded_at, superseded_reason) values
  (pg_temp.dut(1), pg_temp.sub(1), pg_temp.dec(1), '2027-01-10', pg_temp.d(1), 'pgTAP SDP A', 'mcdonalds', 7, '2027-01-04', 'DS', null, null),
  (pg_temp.dut(2), pg_temp.sub(2), pg_temp.dec(2), '2027-01-10', pg_temp.d(2), 'pgTAP SDP B', 'mcdonalds', 7, '2027-01-04', 'DS', null, null),
  (pg_temp.dut(3), pg_temp.sub(1), pg_temp.dec(3), '2027-01-10', pg_temp.d(1), 'pgTAP SDP A', 'mcdonalds', 7, '2027-01-04', 'NS', now(), 'restored'),
  (pg_temp.dut(3), pg_temp.sub(1), pg_temp.dec(4), '2027-01-10', pg_temp.d(1), 'pgTAP SDP A', 'mcdonalds', 7, '2027-01-04', 'NS', null, null),
  (pg_temp.dut(4), pg_temp.sub(1), pg_temp.dec(5), '2027-01-10', pg_temp.d(1), 'pgTAP SDP A', 'mcdonalds', 7, '2027-01-04', 'DS', now(), 'reopened'),
  (pg_temp.dut(4), pg_temp.sub(1), null, '2027-01-10', pg_temp.d(1), 'pgTAP SDP A', 'mcdonalds', 7, '2027-01-04', 'DS', null, null);

set local role authenticated;
select pg_temp.act(1);
select is(pg_temp.rows(1, 1), 'Sample, Guard A by Sample, Approver One,Sample, Guard C by Sample, Approver Two', 'batch 1: only its own guards; the re-approved day is attributed to the new decider');
select is(pg_temp.rows(2, 2), 'Sample, Guard B by Sample, Approver One', 'batch 2 (same dates): only its own guard, nobody from batch 1');
select is(position('Guard D' in pg_temp.rows(1, 1)), 0, 'a superseded approval (the day was reopened and waits again) is never listed');
select is((select count(*)::int from jsonb_array_elements(public.seven_day_payroll_rows('mcdonalds', pg_temp.bt(1), pg_temp.pd(1))) r where r ->> 'guard_name' = 'Sample, Guard C'), 1, 'a day approved twice (restore) is listed once');
select is(pg_temp.rows(1, 2), '22023', 'a period of another batch is refused');
select is(pg_temp.rows(1, 99), '22023', 'a made-up period is refused');
select is(public.seven_day_payroll_rows('planet-sports', pg_temp.bt(1), pg_temp.pd(1)), '[]'::jsonb, 'the other client has an empty list, not null');
select pg_temp.act(4);
select is(pg_temp.rows(1, 1), '', 'an SA of another site reads none of site A''s approvals');
select pg_temp.act(3);
select is(pg_temp.rows(1, 1), 'Sample, Guard A by Sample, Approver One,Sample, Guard C by Sample, Approver Two', 'the SA of site A reads their own site''s approvals');
reset role;
select ok(not has_function_privilege('anon', 'public.seven_day_payroll_rows(text, uuid, uuid)', 'execute'), 'grants: anon cannot run the payroll list');
select ok(has_function_privilege('authenticated', 'public.seven_day_payroll_rows(text, uuid, uuid)', 'execute') and has_function_privilege('service_role', 'public.seven_day_payroll_rows(text, uuid, uuid)', 'execute'), 'grants: authenticated and service_role can');

select * from finish();
rollback;
