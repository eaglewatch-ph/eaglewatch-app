-- #2450: a Start-to-End gap of ~41.7 days or more overflowed numeric(5,2) inside apply_soundoff_to_dtr (hours_worked on the End's
-- ON CONFLICT branch, also reached by rederive_dtr_cell) and dar_apply_entry_to_dtr (v_hours), so the sound-off / DAR write failed with
-- "numeric field overflow". Migration 20270101140000_dtr_hours_overflow_clamp.sql stores an unstorable span as NULL hours (uncredited,
-- never 999.99) and leaves smaller gaps alone.
-- Guard A: Start + End (12 h declared) 64 days apart. Guard B (control): a normal 12 h shift. Guard C: a 64-day DAR row.
-- Guard D: Start + End with NO declared hours 64 days apart. Synthetic data only; all rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(23);

insert into auth.users (id, email, aud, role) values
  ('b0b0b0b0-0000-4000-8000-0000000000d1', 'pgtap-clamp-submitter@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.employees (id, employee_type) values
  ('e2e2e2e2-0000-4000-8000-0000000000d1', 'guard'),
  ('e2e2e2e2-0000-4000-8000-0000000000d2', 'guard'),
  ('e2e2e2e2-0000-4000-8000-0000000000d3', 'guard'),
  ('e2e2e2e2-0000-4000-8000-0000000000d4', 'guard');
insert into public.detachments (id, name, area, city) values
  ('d0d0d0d0-0000-4000-8000-0000000000d1', 'pgtap clamp detachment', 'NCR', 'pgtap city');

-- Guard A: the 64-day gap. The soundoff trigger applies each row to dtr_entries.
select lives_ok($$insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  ('50000000-0000-4000-8000-0000000000d1', 'e2e2e2e2-0000-4000-8000-0000000000d1', 'b0b0b0b0-0000-4000-8000-0000000000d1', 'd0d0d0d0-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-09-01T08:00:00+08:00')$$,
  'a Start files');
select lives_ok($$insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values
  ('50000000-0000-4000-8000-0000000000d2', 'e2e2e2e2-0000-4000-8000-0000000000d1', 'b0b0b0b0-0000-4000-8000-0000000000d1', 'd0d0d0d0-0000-4000-8000-0000000000d1', 'DS', 'end', '2026-11-04T08:00:00+08:00', 12)$$,
  'an End 64 days after its Start files without a numeric overflow');
select is((select hours_worked from public.dtr_entries where guard_id = 'e2e2e2e2-0000-4000-8000-0000000000d1' and work_date = '2026-09-01'),
  null::numeric, 'hours_worked of an unstorable span stays uncredited (NULL), not 999.99');
select is((select hours_rendered from public.dtr_entries where guard_id = 'e2e2e2e2-0000-4000-8000-0000000000d1' and work_date = '2026-09-01'),
  12::numeric, 'hours_rendered keeps the filed value');
select lives_ok($$select public.rederive_dtr_cell('e2e2e2e2-0000-4000-8000-0000000000d1', '2026-09-01')$$, 'rederive of the 64-day cell does not fail');
select is((select hours_worked from public.dtr_entries where guard_id = 'e2e2e2e2-0000-4000-8000-0000000000d1' and work_date = '2026-09-01'),
  null::numeric, 'and rederive keeps it NULL');

-- Guard B (control): below the limit nothing changes.
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  ('50000000-0000-4000-8000-0000000000e1', 'e2e2e2e2-0000-4000-8000-0000000000d2', 'b0b0b0b0-0000-4000-8000-0000000000d1', 'd0d0d0d0-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-09-01T08:00:00+08:00');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values
  ('50000000-0000-4000-8000-0000000000e2', 'e2e2e2e2-0000-4000-8000-0000000000d2', 'b0b0b0b0-0000-4000-8000-0000000000d1', 'd0d0d0d0-0000-4000-8000-0000000000d1', 'DS', 'end', '2026-09-01T20:00:00+08:00', 12);
select is((select hours_worked from public.dtr_entries where guard_id = 'e2e2e2e2-0000-4000-8000-0000000000d2' and work_date = '2026-09-01'),
  12.00::numeric, 'a normal 12 h shift is stored unchanged');

-- Guard C: dar_apply_entry_to_dtr with a 64-day time_in/time_out span (the row is built, not inserted).
select lives_ok($$select public.dar_apply_entry_to_dtr(jsonb_populate_record(null::public.dar_entries, jsonb_build_object(
  'id', 'a0a0a0a0-0000-4000-8000-0000000000d1', 'detachment_id', 'd0d0d0d0-0000-4000-8000-0000000000d1',
  'post_id', 'c0c0c0c0-0000-4000-8000-0000000000d1', 'work_date', '2026-09-01', 'shift', 'DS',
  'guard_id', 'e2e2e2e2-0000-4000-8000-0000000000d3', 'status_code', 'present', 'draft_or_submitted', 'submitted',
  'time_from_schedule', false, 'carried_from_yesterday', false, 'is_late', false,
  'time_in', '2026-09-01T08:00:00+08:00', 'time_out', '2026-11-04T08:00:00+08:00')))$$,
  'a DAR row spanning 64 days applies without a numeric overflow');
select is((select hours_rendered from public.dtr_entries where guard_id = 'e2e2e2e2-0000-4000-8000-0000000000d3' and work_date = '2026-09-01'),
  null::numeric, 'the DAR hours_rendered of an unstorable span are NULL, not 999.99');
select is((select hours_worked from public.dtr_entries where guard_id = 'e2e2e2e2-0000-4000-8000-0000000000d3' and work_date = '2026-09-01'),
  null::numeric, 'and so are its hours_worked');
-- NULL also reads back from a missing row: the cell must exist, with the row's own time_out and a present status.
select is((select time_out from public.dtr_entries where guard_id = 'e2e2e2e2-0000-4000-8000-0000000000d3' and work_date = '2026-09-01'),
  '2026-11-04T08:00:00+08:00'::timestamptz, 'the DAR cell exists and keeps the typed time_out');
select is((select status from public.dtr_entries where guard_id = 'e2e2e2e2-0000-4000-8000-0000000000d3' and work_date = '2026-09-01'),
  'present', 'and is present');

-- Guard D: an End with no declared hours (hours_rendered NULL) must not fall back to a credited 999.99 via hours_worked.
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  ('50000000-0000-4000-8000-0000000000f1', 'e2e2e2e2-0000-4000-8000-0000000000d4', 'b0b0b0b0-0000-4000-8000-0000000000d1', 'd0d0d0d0-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-09-01T08:00:00+08:00');
select lives_ok($$insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  ('50000000-0000-4000-8000-0000000000f2', 'e2e2e2e2-0000-4000-8000-0000000000d4', 'b0b0b0b0-0000-4000-8000-0000000000d1', 'd0d0d0d0-0000-4000-8000-0000000000d1', 'DS', 'end', '2026-11-04T08:00:00+08:00')$$,
  'an End with no hours 64 days after its Start still files');
select is((select hours_worked from public.dtr_entries where guard_id = 'e2e2e2e2-0000-4000-8000-0000000000d4' and work_date = '2026-09-01'),
  null::numeric, 'no hours_worked is credited for it');
select is((select hours_rendered from public.dtr_entries where guard_id = 'e2e2e2e2-0000-4000-8000-0000000000d4' and work_date = '2026-09-01'),
  null::numeric, 'and no hours_rendered either');
select is((select time_out from public.dtr_entries where guard_id = 'e2e2e2e2-0000-4000-8000-0000000000d4' and work_date = '2026-09-01'),
  '2026-11-04T08:00:00+08:00'::timestamptz, 'the End reached the cell: time_out is the End''s');
select is((select status from public.dtr_entries where guard_id = 'e2e2e2e2-0000-4000-8000-0000000000d4' and work_date = '2026-09-01'),
  'present', 'and the cell is present');
select lives_ok($$select public.rederive_dtr_cell('e2e2e2e2-0000-4000-8000-0000000000d4', '2026-09-01')$$, 'rederive of the NULL-hours cell does not fail');
select is((select hours_worked from public.dtr_entries where guard_id = 'e2e2e2e2-0000-4000-8000-0000000000d4' and work_date = '2026-09-01'),
  null::numeric, 'after rederive hours_worked is still NULL');
select is((select hours_rendered from public.dtr_entries where guard_id = 'e2e2e2e2-0000-4000-8000-0000000000d4' and work_date = '2026-09-01'),
  null::numeric, 'and hours_rendered is still NULL');
select is((select time_out from public.dtr_entries where guard_id = 'e2e2e2e2-0000-4000-8000-0000000000d4' and work_date = '2026-09-01'),
  '2026-11-04T08:00:00+08:00'::timestamptz, 'and the rederived cell still has the End''s time_out');

-- Grants stay service-role only (allow + deny).
select ok(has_function_privilege('service_role', 'public.apply_soundoff_to_dtr(uuid,uuid,uuid,text,text,timestamptz,numeric)', 'EXECUTE')
  and has_function_privilege('service_role', 'public.dar_apply_entry_to_dtr(public.dar_entries)', 'EXECUTE'),
  'service_role may execute both functions');
select ok(not has_function_privilege('authenticated', 'public.apply_soundoff_to_dtr(uuid,uuid,uuid,text,text,timestamptz,numeric)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.apply_soundoff_to_dtr(uuid,uuid,uuid,text,text,timestamptz,numeric)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.dar_apply_entry_to_dtr(public.dar_entries)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.dar_apply_entry_to_dtr(public.dar_entries)', 'EXECUTE'),
  'anon and authenticated may not');

select * from finish();
rollback;
