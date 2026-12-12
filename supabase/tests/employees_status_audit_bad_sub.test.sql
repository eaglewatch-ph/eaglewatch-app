-- Proof for #2830: the status-audit trigger (trg_employees_status_audit -> log_employee_status_change) read auth.uid() bare, and auth.uid()
-- raises 22P02 when the JWT `sub` is not a uuid, so every UPDATE of employees.status aborted in such a session. The change must commit, and the
-- audit row records no actor (changed_by NULL; the table has no "untrusted" column). A real uuid sub must still be recorded (the fix must not
-- swallow every actor). #2910 (same file, second half): a status change across the terminal boundary also runs resignation_actor() (via
-- tr_employees_resignation_epoch), which read auth.uid() bare too. Synthetic fixtures only; everything rolls back. Run by `supabase test db`.
begin;
create extension if not exists pgtap with schema extensions;
select plan(19);

insert into public.employees (id, employee_type, status, first_name, last_name)
values ('b4d5b4d5-0000-4000-8000-000000000001', 'guard', 'on_duty', 'pgtap', 'badsub');

-- a malformed sub, set both ways auth.uid() reads it (the legacy single claim first, then the claims object)
select set_config('request.jwt.claim.sub', 'not-a-uuid', true);
select set_config('request.jwt.claims', '{"sub":"not-a-uuid","role":"authenticated"}', true);

select lives_ok(
  $$update public.employees set status = 'on_sick_leave' where id = 'b4d5b4d5-0000-4000-8000-000000000001'$$,
  'a status update commits in a session whose JWT sub is not a uuid');
select is((select status from public.employees where id = 'b4d5b4d5-0000-4000-8000-000000000001'), 'on_sick_leave', 'and the new status is stored');
select is((select count(*)::int from public.employees_status_audit where employee_id = 'b4d5b4d5-0000-4000-8000-000000000001'), 1, 'and exactly one audit row is written');
select is((select old_status || '>' || new_status from public.employees_status_audit where employee_id = 'b4d5b4d5-0000-4000-8000-000000000001'), 'on_duty>on_sick_leave', 'carrying the old and new status');
select is((select changed_by from public.employees_status_audit where employee_id = 'b4d5b4d5-0000-4000-8000-000000000001'), null::uuid, 'with no actor recorded (changed_by NULL)');

-- #2746: the employee edit-history trigger reads the same malformed claim. It must not abort the update (the 22P02 class above) and records no actor.
select is((select count(*)::int from public.employee_edit_history where employee_id = 'b4d5b4d5-0000-4000-8000-000000000001' and op = 'update'), 1,
  '#2746: the bad-sub status update also appended exactly one edit-history row (the update committed past the history trigger)');
select is((select actor_id from public.employee_edit_history where employee_id = 'b4d5b4d5-0000-4000-8000-000000000001' and op = 'update'), null::uuid,
  '#2746: and that history row has actor_id NULL (a malformed sub is not trusted as an actor)');

-- #3135: the name-audit trigger (trg_employees_name_audit -> log_employee_name_change) read auth.uid() bare too, so a name change aborted (22P02) in
-- the same malformed-sub session. It must commit and record no actor.
select lives_ok(
  $$update public.employees set last_name = 'badsubrenamed' where id = 'b4d5b4d5-0000-4000-8000-000000000001'$$,
  '#3135: a name change commits in a session whose JWT sub is not a uuid');
-- exactly one row (a trigger that skipped the insert would leave the scalar subquery NULL and pass a bare NULL comparison)
select is((select count(*)::int from public.employees_name_audit where employee_id = 'b4d5b4d5-0000-4000-8000-000000000001' and new_last_name = 'badsubrenamed' and changed_by is null), 1,
  '#3135: and exactly one name-audit row is written, with changed_by NULL');

-- control: a well-formed sub is still recorded as the actor
select set_config('request.jwt.claim.sub', 'b4d5b4d5-0000-4000-8000-0000000000a1', true);
select set_config('request.jwt.claims', '{"sub":"b4d5b4d5-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
update public.employees set status = 'on_duty' where id = 'b4d5b4d5-0000-4000-8000-000000000001';
select is((select changed_by from public.employees_status_audit where employee_id = 'b4d5b4d5-0000-4000-8000-000000000001' and new_status = 'on_duty'),
  'b4d5b4d5-0000-4000-8000-0000000000a1'::uuid, 'control: a uuid sub is still recorded as changed_by');
select is((select count(*)::int from public.employees_status_audit where employee_id = 'b4d5b4d5-0000-4000-8000-000000000001'), 2, 'control: the second change adds one more row');

-- #2910: crossing the terminal boundary (on_duty <-> resigned) runs employees_resignation_epoch -> resignation_actor(). With a malformed sub that
-- aborted the whole UPDATE (22P02), so an employee could not be resigned or reinstated from such a session.
insert into public.employees (id, employee_type, status, first_name, last_name)
values ('b4d5b4d5-0000-4000-8000-000000000002', 'guard', 'on_duty', 'pgtap', 'badsubexit');
select set_config('request.jwt.claim.sub', 'not-a-uuid', true);
select set_config('request.jwt.claims', '{"sub":"not-a-uuid","role":"authenticated"}', true);

select lives_ok(
  $$update public.employees set status = 'resigned' where id = 'b4d5b4d5-0000-4000-8000-000000000002'$$,
  '#2910: on_duty -> resigned commits in a session whose JWT sub is not a uuid (was 22P02 from resignation_actor)');
select is((select epoch from public.employee_resignation_epochs where employee_id = 'b4d5b4d5-0000-4000-8000-000000000002'), 1,
  '#2910: and the employment epoch moved (the epoch trigger ran to the end)');
select lives_ok(
  $$update public.employees set status = 'on_duty' where id = 'b4d5b4d5-0000-4000-8000-000000000002'$$,
  '#2910: resigned -> on_duty (exit undone / rehire) commits in the same session');
select is((select epoch from public.employee_resignation_epochs where employee_id = 'b4d5b4d5-0000-4000-8000-000000000002'), 2,
  '#2910: and the epoch moved again');

-- the actor the epoch trigger hands to the tag writer (non_conforming_tags.tagged_by / resolved_by must never get NULL)
select is(public.resignation_actor(), '00000000-0000-0000-0000-0000000005a5'::uuid,
  '#2910: a malformed sub with no ew.actor attributes to the system actor, not NULL');
select set_config('ew.actor', 'b4d5b4d5-0000-4000-8000-0000000000a2', true);
select is(public.resignation_actor(), 'b4d5b4d5-0000-4000-8000-0000000000a2'::uuid,
  '#2910: a malformed sub falls through to the ew.actor the wrapper set');
select set_config('request.jwt.claim.sub', 'b4d5b4d5-0000-4000-8000-0000000000a1', true);
select set_config('request.jwt.claims', '{"sub":"b4d5b4d5-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is(public.resignation_actor(), 'b4d5b4d5-0000-4000-8000-0000000000a1'::uuid,
  'control: a uuid sub still wins over ew.actor (the fix does not swallow a real actor)');
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claims', '', true);
select set_config('ew.actor', '', true);
select is(public.resignation_actor(), '00000000-0000-0000-0000-0000000005a5'::uuid,
  'control: no claims and no ew.actor still gives the system actor');

select * from finish();
rollback;
