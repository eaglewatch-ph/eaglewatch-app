-- EW #2652: pgTAP for supabase/migrations/20270111100000_guard_soundoffs_hours_bound.sql, executed as the real session roles.
-- EW #2695: also covers 20270111100200_guard_soundoffs_hours_bound_own_end_cap.sql (a staff caller's OWN End is capped at 24 h, by user_id and by linked_user_ids).
-- EW #2732: also covers 20270113100000_guard_soundoffs_hours_bound_null_end_update.sql (an UPDATE can no longer leave an End with NULL hours, by hours or by type flip).
-- A separate file (not guard_soundoff_locked_writes.test.sql): that file's fixtures are service-role RPC fixtures in closed payroll periods with a fixed plan(162) and no
-- guard session that owns an employee row; the INSERT policy needs one.
-- #3224 (20270124110100): an own filing must carry the server's time, so every OWN row below is stamped now() (the staff-on-behalf rows for e0003 keep explicit dates).
-- Each case names the production failure it catches. Synthetic data only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(19);

insert into auth.users (id, email, aud, role) values
  ('26520000-0000-4000-8000-0000000000a1', 'pgtap-hb-guard@pgtap.invalid', 'authenticated', 'authenticated'),
  ('26520000-0000-4000-8000-0000000000a2', 'pgtap-hb-sa@pgtap.invalid',    'authenticated', 'authenticated'),
  ('26520000-0000-4000-8000-0000000000a3', 'pgtap-hb-sa-alias@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['guard'], status = 'active' where id = '26520000-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['sa'],    status = 'active' where id = '26520000-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['sa'],    status = 'active' where id = '26520000-0000-4000-8000-0000000000a3';

insert into public.employees (id, employee_type, full_name, guard_code, user_id) values
  ('26520000-0000-4000-8000-0000000e0001', 'guard', 'HB Guard', 'HB-1', '26520000-0000-4000-8000-0000000000a1'),
  ('26520000-0000-4000-8000-0000000e0002', 'guard', 'HB Staff', 'HB-2', '26520000-0000-4000-8000-0000000000a2'),
  ('26520000-0000-4000-8000-0000000e0003', 'guard', 'HB Other Guard', 'HB-3', null);
-- a4's only link to its own employee record is linked_user_ids (an additional login on the same person), no user_id
insert into public.employees (id, employee_type, full_name, guard_code, user_id, linked_user_ids) values
  ('26520000-0000-4000-8000-0000000e0004', 'guard', 'HB Staff Alias', 'HB-4', null, array['26520000-0000-4000-8000-0000000000a3']::uuid[]);
insert into public.detachments (id, name, area, city, start_date) values
  ('26520000-0000-4000-8000-0000000d0001', 'pgTAP HB A', 'NCR', 'Pgtap City', '2025-01-01');
insert into public.detachment_supervisors (detachment_id, employee_id) values
  ('26520000-0000-4000-8000-0000000d0001', '26520000-0000-4000-8000-0000000e0002');

-- #3241 (20270125090000): an own End lands only on a live open Start, so the two own Ends that must land (the guard's and the SA's) have one: a Start filed 2 hours ago
insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  ('26520000-0000-4000-8000-0000000e0001', '26520000-0000-4000-8000-0000000000a1', '26520000-0000-4000-8000-0000000d0001', 'DS', 'start', now() - interval '26 hours'),   -- #3554: the guard's first stint is on an earlier work date, so their later own Start below is not a same-day replacement
  ('26520000-0000-4000-8000-0000000e0002', '26520000-0000-4000-8000-0000000000a2', '26520000-0000-4000-8000-0000000d0001', 'DS', 'start', now() - interval '2 hours');

-- ===== the guard (a1) files their own End ==================================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26520000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);

select lives_ok($$insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, hours_rendered, submitted_at)
                  values ('26520000-0000-4000-8000-0000000e0001', '26520000-0000-4000-8000-0000000000a1', '26520000-0000-4000-8000-0000000d0001', 'DS', 'end', 24, now())$$,
                'allow: a guard files their own End at the 24 h cap');
select throws_ok($$insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, hours_rendered, submitted_at)
                   values ('26520000-0000-4000-8000-0000000e0001', '26520000-0000-4000-8000-0000000000a1', '26520000-0000-4000-8000-0000000d0001', 'DS', 'end', 24.01, now())$$,
                 '23514', 'guard_soundoffs.hours_rendered out of range for this caller', 'deny: a guard cannot INSERT 24.01 h through PostgREST (would be copied into the DTR)');
select throws_ok($$insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, hours_rendered, submitted_at)
                   values ('26520000-0000-4000-8000-0000000e0001', '26520000-0000-4000-8000-0000000000a1', '26520000-0000-4000-8000-0000000d0001', 'DS', 'end', 0.4, now())$$,
                 '23514', 'guard_soundoffs.hours_rendered out of range for this caller', 'deny: a guard cannot INSERT 0.4 h (below the 0.5 h floor)');
select lives_ok($$insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, hours_rendered, submitted_at)
                  values ('26520000-0000-4000-8000-0000000e0001', '26520000-0000-4000-8000-0000000000a1', '26520000-0000-4000-8000-0000000d0001', 'DS', 'start', null, now())$$,
                'allow: NULL hours (a Start) is never bounded');
select throws_ok($$insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, hours_rendered, submitted_at)
                   values ('26520000-0000-4000-8000-0000000e0001', '26520000-0000-4000-8000-0000000000a1', '26520000-0000-4000-8000-0000000d0001', 'DS', 'end', null, now())$$,
                 '23514', 'guard_soundoffs.hours_rendered out of range for this caller', 'deny: a guard cannot INSERT an End with NULL hours (the DTR would derive hours_worked from the Start->End gap, uncapped)');

-- ===== the SA (a2) backfills for another guard =============================================================================
select set_config('request.jwt.claims', '{"sub":"26520000-0000-4000-8000-0000000000a2","role":"authenticated"}', true);

select lives_ok($$insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, hours_rendered, submitted_at)
                  values ('26520000-0000-4000-8000-0000000e0003', '26520000-0000-4000-8000-0000000000a2', '26520000-0000-4000-8000-0000000d0001', 'DS', 'end', 48, '2026-05-06 10:00+08')$$,
                'allow: an SA backfill for another guard may carry 48 h (the correction cap)');
select throws_ok($$insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, hours_rendered, submitted_at)
                   values ('26520000-0000-4000-8000-0000000e0003', '26520000-0000-4000-8000-0000000000a2', '26520000-0000-4000-8000-0000000d0001', 'DS', 'end', 48.01, '2026-05-07 10:00+08')$$,
                 '23514', 'guard_soundoffs.hours_rendered out of range for this caller', 'deny: even staff cannot INSERT 48.01 h');

-- ===== #2695: a staff caller's OWN End is capped at the guard range (0.5-24), by user_id and by linked_user_ids ================
-- (the SA a2 is employee e0002; the SA a3 is employee e0004 through linked_user_ids only)
select throws_ok($$insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, hours_rendered, submitted_at)
                   values ('26520000-0000-4000-8000-0000000e0002', '26520000-0000-4000-8000-0000000000a2', '26520000-0000-4000-8000-0000000d0001', 'DS', 'end', 30, now())$$,
                 '23514', 'guard_soundoffs.hours_rendered out of range for this caller', 'deny: an SA cannot INSERT an End of 30 h on their OWN employee record (user_id)');
select lives_ok($$insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, hours_rendered, submitted_at)
                  values ('26520000-0000-4000-8000-0000000e0002', '26520000-0000-4000-8000-0000000000a2', '26520000-0000-4000-8000-0000000d0001', 'DS', 'end', 24, now())$$,
                'allow: an SA may INSERT their OWN End at the 24 h cap');
select lives_ok($$insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, hours_rendered, submitted_at)
                  values ('26520000-0000-4000-8000-0000000e0003', '26520000-0000-4000-8000-0000000000a2', '26520000-0000-4000-8000-0000000d0001', 'DS', 'end', 30, '2026-05-11 10:00+08')$$,
                'allow: the same SA may INSERT a COLLEAGUE''s End at 30 h (staff correcting someone else keep 0-48)');
select set_config('request.jwt.claims', '{"sub":"26520000-0000-4000-8000-0000000000a3","role":"authenticated"}', true);
select throws_ok($$insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, hours_rendered, submitted_at)
                   values ('26520000-0000-4000-8000-0000000e0004', '26520000-0000-4000-8000-0000000000a3', '26520000-0000-4000-8000-0000000d0001', 'DS', 'end', 30, now())$$,
                 '23514', 'guard_soundoffs.hours_rendered out of range for this caller', 'deny: an SA cannot INSERT 30 h on an employee record they own only through linked_user_ids');

-- ===== the service role is exempt by design ================================================================================
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select lives_ok($$insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, hours_rendered, submitted_at)
                  values ('26520000-0000-4000-8000-0000000e0003', '26520000-0000-4000-8000-0000000000a2', '26520000-0000-4000-8000-0000000d0001', 'DS', 'end', 999.99, '2026-05-08 10:00+08')$$,
                'allow: the service role (locked RPCs, Tag as Start + End) is exempt');
select lives_ok($$insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, hours_rendered, submitted_at)
                  values ('26520000-0000-4000-8000-0000000e0002', '26520000-0000-4000-8000-0000000000a2', '26520000-0000-4000-8000-0000000d0001', 'DS', 'end', 30, now())$$,
                'allow: the service role may still write 30 h on an employee record that belongs to a staff login (exempt by design)');

-- ===== #2732: an UPDATE cannot leave an End with NULL hours ===================================================================
-- No session UPDATE policy reaches this table, so the UPDATE cases run as the table owner (RLS does not apply) with a session's JWT claims set: the trigger reads auth.uid() / auth.role() from them.
-- Fixtures first, as the service role (exempt): a legacy End with NULL hours, a Start with NULL hours, and a normal 10 h End.
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, hours_rendered, submitted_at) values
  ('26520000-0000-4000-8000-00000005e001', '26520000-0000-4000-8000-0000000e0003', '26520000-0000-4000-8000-0000000000a2', '26520000-0000-4000-8000-0000000d0001', 'DS', 'end',   null, '2026-05-14 10:00+08'),
  ('26520000-0000-4000-8000-00000005e002', '26520000-0000-4000-8000-0000000e0003', '26520000-0000-4000-8000-0000000000a2', '26520000-0000-4000-8000-0000000d0001', 'DS', 'start', null, '2026-05-15 08:00+08'),
  ('26520000-0000-4000-8000-00000005e003', '26520000-0000-4000-8000-0000000e0003', '26520000-0000-4000-8000-0000000000a2', '26520000-0000-4000-8000-0000000d0001', 'DS', 'end',   10,   '2026-05-16 10:00+08');
reset role;
select set_config('request.jwt.claims', '{"sub":"26520000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok($$update public.guard_soundoffs set hours_rendered = null where id = '26520000-0000-4000-8000-00000005e003'$$,
                 '23514', 'guard_soundoffs.hours_rendered out of range for this caller', 'deny: a non-staff caller cannot UPDATE an End''s hours to NULL (DTR hours would come from the uncapped gap)');
select throws_ok($$update public.guard_soundoffs set type = 'end' where id = '26520000-0000-4000-8000-00000005e002'$$,
                 '23514', 'guard_soundoffs.hours_rendered out of range for this caller', 'deny: an UPDATE flipping a NULL-hours Start to an End is refused (the trigger fires on type)');
select lives_ok($$update public.guard_soundoffs set hours_rendered = hours_rendered, type = type where id = '26520000-0000-4000-8000-00000005e001'$$,
                'allow: touching a legacy NULL-hours End with the same hours and type passes');
select set_config('request.jwt.claims', '{"sub":"26520000-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select throws_ok($$update public.guard_soundoffs set hours_rendered = null where id = '26520000-0000-4000-8000-00000005e003'$$,
                 '23514', 'guard_soundoffs.hours_rendered out of range for this caller', 'deny: a staff caller cannot UPDATE an End''s hours to NULL either');
select lives_ok($$update public.guard_soundoffs set hours_rendered = 12 where id = '26520000-0000-4000-8000-00000005e003'$$,
                'allow: a staff caller may still UPDATE an End to an in-range 12 h (the UPDATE path is bounded, not shut)');
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select lives_ok($$update public.guard_soundoffs set hours_rendered = null where id = '26520000-0000-4000-8000-00000005e003'$$,
                'allow: the service role may set NULL (exempt by design, as for INSERT)');

reset role;
select set_config('request.jwt.claims', '', true);
select * from finish();
rollback;
