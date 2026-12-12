-- Parity proof for public.soundoff_work_date on Start/End timestamp ties (issue #1492, R4-B1).
-- TypeScript twin: lib/soundoff/__tests__/edit-lock.test.ts, describe 'Start/End timestamp ties (R4-B1)' (the edit lock
-- re-implements this anchor rule in TS and must agree with it). SQL side pinned HERE; the TS side points back at this file.
-- Both suites assert the SAME instants: TIE_T = 2026-09-10T12:00:00+08:00, NEXT_END = 2026-09-11T00:30:00.123456+00:00.
--
-- Under test (supabase/migrations/20260702190000_guard_soundoffs_soft_delete.sql, section 2a): an End anchors to the PHT date
-- of the latest live Start before it that no live End has already closed. "Closed" uses a STRICT comparison
-- (`e.submitted_at > s.submitted_at`), so an End that ties its Start to the microsecond does NOT close it: the next End
-- still anchors to the tied Start's day, and the tied End itself is an orphan on its own PHT date. Run by `supabase test db`.
--
-- Fixtures are created as the privileged connection. Guard A: Start + End tied at TIE_T, then NEXT_END. Guard B (control):
-- End one microsecond AFTER the Start, so the Start IS closed and NEXT_END is an orphan (proves the strict rule bites).
-- Guard C: as A, but the tied End is soft-deleted. Synthetic data only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(9);

-- ---- fixtures ----------------------------------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('b0b0b0b0-0000-4000-8000-0000000000a1', 'pgtap-tie-submitter@pgtap.invalid', 'authenticated', 'authenticated');

insert into public.employees (id, employee_type) values
  ('e2e2e2e2-0000-4000-8000-00000000000a', 'guard'),
  ('e2e2e2e2-0000-4000-8000-00000000000b', 'guard'),
  ('e2e2e2e2-0000-4000-8000-00000000000c', 'guard');

-- Guard A: tied Start + End at TIE_T, next End at NEXT_END.
insert into public.guard_soundoffs (id, guard_id, submitted_by, shift, type, submitted_at) values
  ('50000000-0000-4000-8000-0000000000a1', 'e2e2e2e2-0000-4000-8000-00000000000a', 'b0b0b0b0-0000-4000-8000-0000000000a1', 'DS', 'start', '2026-09-10T12:00:00+08:00'),
  ('50000000-0000-4000-8000-0000000000a2', 'e2e2e2e2-0000-4000-8000-00000000000a', 'b0b0b0b0-0000-4000-8000-0000000000a1', 'DS', 'end',   '2026-09-10T12:00:00+08:00'),
  ('50000000-0000-4000-8000-0000000000a3', 'e2e2e2e2-0000-4000-8000-00000000000a', 'b0b0b0b0-0000-4000-8000-0000000000a1', 'DS', 'end',   '2026-09-11T00:30:00.123456+00:00');
-- Guard B (control): End 1 microsecond after the Start closes it.
insert into public.guard_soundoffs (id, guard_id, submitted_by, shift, type, submitted_at) values
  ('50000000-0000-4000-8000-0000000000b1', 'e2e2e2e2-0000-4000-8000-00000000000b', 'b0b0b0b0-0000-4000-8000-0000000000a1', 'DS', 'start', '2026-09-10T12:00:00+08:00'),
  ('50000000-0000-4000-8000-0000000000b2', 'e2e2e2e2-0000-4000-8000-00000000000b', 'b0b0b0b0-0000-4000-8000-0000000000a1', 'DS', 'end',   '2026-09-10T04:00:00.000001+00:00'),
  ('50000000-0000-4000-8000-0000000000b3', 'e2e2e2e2-0000-4000-8000-00000000000b', 'b0b0b0b0-0000-4000-8000-0000000000a1', 'DS', 'end',   '2026-09-11T00:30:00.123456+00:00');
-- Guard C: as A, with the tied End soft-deleted (a trashed End closes nothing and is not itself an anchor).
insert into public.guard_soundoffs (id, guard_id, submitted_by, shift, type, submitted_at, deleted_at) values
  ('50000000-0000-4000-8000-0000000000c1', 'e2e2e2e2-0000-4000-8000-00000000000c', 'b0b0b0b0-0000-4000-8000-0000000000a1', 'DS', 'start', '2026-09-10T12:00:00+08:00', null),
  ('50000000-0000-4000-8000-0000000000c2', 'e2e2e2e2-0000-4000-8000-00000000000c', 'b0b0b0b0-0000-4000-8000-0000000000a1', 'DS', 'end',   '2026-09-10T12:00:00+08:00', '2026-09-12T00:00:00+00:00'),
  ('50000000-0000-4000-8000-0000000000c3', 'e2e2e2e2-0000-4000-8000-00000000000c', 'b0b0b0b0-0000-4000-8000-0000000000a1', 'DS', 'end',   '2026-09-11T00:30:00.123456+00:00', null);

-- ---- assertions --------------------------------------------------------------------------------------------------------
select is(public.soundoff_work_date('e2e2e2e2-0000-4000-8000-00000000000a', 'end', '2026-09-11T00:30:00.123456+00:00'),
          '2026-09-10'::date,
          'tie: the next End anchors to the tied Start day (a same-instant End does not close the Start)');
select is(public.soundoff_work_date('e2e2e2e2-0000-4000-8000-00000000000a', 'end', '2026-09-10T12:00:00+08:00'),
          '2026-09-10'::date,
          'tie: the tied End itself has no earlier Start, so it is an orphan on its own PHT date');
select is(public.soundoff_work_date('e2e2e2e2-0000-4000-8000-00000000000a', 'start', '2026-09-10T12:00:00+08:00'),
          '2026-09-10'::date,
          'a Start is always its own PHT date');
select is(public.soundoff_work_date('e2e2e2e2-0000-4000-8000-00000000000b', 'end', '2026-09-11T00:30:00.123456+00:00'),
          '2026-09-11'::date,
          'control: an End 1 microsecond after the Start closes it, so the next End is an orphan on 09-11 (the strict rule bites)');
select is(public.soundoff_work_date('e2e2e2e2-0000-4000-8000-00000000000c', 'end', '2026-09-11T00:30:00.123456+00:00'),
          '2026-09-10'::date,
          'soft-deleted tied End is ignored: the next End still anchors to the tied Start day');

-- The insert trigger (trg_upsert_dtr) derives dtr_entries through soundoff_work_date: the next End must land on the
-- tied Start's cell, not open a new 09-11 cell.
select is((select count(*)::int from public.dtr_entries where guard_id = 'e2e2e2e2-0000-4000-8000-00000000000a' and work_date = '2026-09-11'),
          0, 'dtr: guard A has no 09-11 cell (the next End did not become an orphan)');
select is((select time_out from public.dtr_entries where guard_id = 'e2e2e2e2-0000-4000-8000-00000000000a' and work_date = '2026-09-10'),
          '2026-09-11T00:30:00.123456+00:00'::timestamptz,
          'dtr: the next End is recorded as time_out of the 09-10 cell');
select is((select count(*)::int from public.dtr_entries where guard_id = 'e2e2e2e2-0000-4000-8000-00000000000b' and work_date = '2026-09-11'),
          1, 'dtr control: guard B''s orphan End opens its own 09-11 cell');
select is((select count(*)::int from public.dtr_entries where guard_id = 'e2e2e2e2-0000-4000-8000-00000000000c' and work_date = '2026-09-11'),
          0, 'dtr: guard C (tied End trashed) has no 09-11 cell');

select * from finish();
rollback;
