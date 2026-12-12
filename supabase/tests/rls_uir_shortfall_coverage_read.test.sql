-- Does the No-UIR shortfall data reach a COVERING SA? Proof for public.uir_shortfall_by_guard and public.v_uir_shortfall_daily
-- (migrations 20261125130100 / 20261122110200; both SECURITY INVOKER, so the RLS of guard_soundoffs, dtr_entries and guard_uirs applies to
-- the caller), executed as the REAL session roles (`set local role` + request.jwt.claims). Run by `supabase test db`. Everything rolls
-- back; synthetic fixtures only (.invalid addresses, fixed UUIDs).
--
-- Why: the covered-site UIR reads (lib/uir/coverage-scope.ts, QueueSection's readShortfall, ComplianceSection's view read) call the
-- function / view through the SESSION client and rely on the coverage arms of 20261201100100 (sound-offs, DTR) and 20261201100200 (UIRs)
-- to hand the covering SA the covered site's rows for the covered days only. Nothing proved the two halves of the shortfall (attendance
-- = the guard-days, UIRs = what counts against them) both arrive.
--
-- Fixture. X (sa) COVERS detachment B (Y's) 2026-11-10..2026-11-12; Z (sa) owns C and has only a REVOKED window on B. A is X's own.
--   guard  site  evidence                                       admin / Y sees      X sees (covering)
--   g1     B     DS start 11-10, no UIR                         zero 1              zero 1
--   g2     B     DS starts 11-10 + 11-11, no UIR                zero 2              zero 2
--   g3     B     DS start 11-11, ONE UIR 11-11                  one 1               one 1
--   g4     B     DS start 11-11, TWO UIRs 11-11                 not listed          not listed (a hidden UIR would list it)
--   g5     B     DS start 11-13 15:00 (after the window)        zero 1              nothing (outside the window)
--   g10    B     DS start 11-13 09:00 (inside the 12 h tail)    zero 1              zero 1 on 11-13 (sound-off tail: by design)
--   g6     B     confirmed DTR-only day 11-12 (no sound-off)    zero 1              zero 1
--   g7     A     DS start 11-11, no UIR (X's own site)          zero 1              zero 1
--   g8     C     DS start 11-11, no UIR (Z's site)              zero 1              nothing (no scope, no window)
--   g9     B     NS start 11-12 23:30 + ONE UIR 11-13 01:00     one 1 (UIR counts   zero 1 (the UIR is on 11-13, one
--                (night-shift rule: before 08:00 = day before)   for duty day 11-12) day past the window: see the pin)
--   g11    B     DS start 11-09 (before the window)             zero 1              nothing (outside the window)
begin;
create extension if not exists pgtap with schema extensions;
select plan(13);

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('c7c70000-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.e(n int) returns uuid language sql immutable as $$ select ('c7c70000-0000-4000-8000-0000000b' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.d(n int) returns uuid language sql immutable as $$ select ('c7c70000-0000-4000-8000-0000000d' || lpad(n::text, 4, '0'))::uuid $$;
-- the function's rows as "<guard n>:<zero_days>/<one_days>", ordered by guard n; only the fixture guards (b = the 0b.... prefix)
create function pg_temp.sf(p_dets uuid[], p_from date, p_to date) returns text language sql stable as $$
  select coalesce(string_agg((right(r.guard_id::text, 4)::int - 100) || ':' || r.zero_days || '/' || r.one_days, ',' order by r.guard_id), '')
    from public.uir_shortfall_by_guard('{}'::uuid[], p_dets, p_from, p_to) r
   where r.guard_id::text like 'c7c70000-0000-4000-8000-0000000b%' $$;
-- the view's rows for one detachment and day as "<guard n>:<uir_count>"
create function pg_temp.sv(p_det uuid, p_day date) returns text language sql stable as $$
  select coalesce(string_agg((right(v.guard_id::text, 4)::int - 100) || ':' || v.uir_count, ',' order by v.guard_id), '')
    from public.v_uir_shortfall_daily v
   where v.detachment_id = p_det and v.report_date = p_day and v.guard_id::text like 'c7c70000-0000-4000-8000-0000000b%' $$;
grant execute on function pg_temp.u(int), pg_temp.e(int), pg_temp.d(int), pg_temp.sf(uuid[], date, date), pg_temp.sv(uuid, date) to public;

-- ---- users: 1 X (covering SA) · 2 Y (SA of B) · 3 Z (SA of C) · 4 admin · 5 filer ------------------------------------------------
insert into auth.users (id, email, aud, role)
select pg_temp.u(n), 'pgtap-usc-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 5) n;
update public.profiles set roles = array['sa'],    status = 'active' where id in (pg_temp.u(1), pg_temp.u(2), pg_temp.u(3));
update public.profiles set roles = array['admin'], status = 'active' where id = pg_temp.u(4);
update public.profiles set roles = array['guard'], status = 'active' where id = pg_temp.u(5);

-- UIRs-required switch (PR C): REQUIRED with a NULL since, written with the since trigger off.
alter table public.clients disable trigger clients_uirs_required_since_guard;
insert into public.clients (id, name, uirs_required) values ('c7c70000-0000-4000-8000-0000000c0001', 'pgTAP USC client', true);
alter table public.clients enable trigger clients_uirs_required_since_guard;
insert into public.detachments (id, name, area, city, client_id, start_date) values
  (pg_temp.d(1), 'pgTAP USC A', 'NCR', 'Pgtap City', 'c7c70000-0000-4000-8000-0000000c0001', '2025-01-01'),
  (pg_temp.d(2), 'pgTAP USC B', 'NCR', 'Pgtap City', 'c7c70000-0000-4000-8000-0000000c0001', '2025-01-01'),
  (pg_temp.d(3), 'pgTAP USC C', 'NCR', 'Pgtap City', 'c7c70000-0000-4000-8000-0000000c0001', '2025-01-01');
-- employees: e(1..3) = the SAs; guard n = e(100 + n) (g1..g9, g11)
insert into public.employees (id, employee_type, status, user_id, linked_user_ids)
select pg_temp.e(n), 'sa', 'on_duty', pg_temp.u(n), '{}'::uuid[] from generate_series(1, 3) n;
insert into public.employees (id, employee_type, status, linked_user_ids)
select pg_temp.e(100 + n), 'guard', 'on_duty', '{}'::uuid[] from (select generate_series(1, 10) n union all select 11) g;
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  (pg_temp.d(1), pg_temp.e(1), 'Security Assistant'),
  (pg_temp.d(2), pg_temp.e(2), 'Security Assistant'),
  (pg_temp.d(3), pg_temp.e(3), 'Security Assistant');
insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until) values
  (pg_temp.d(2), pg_temp.e(1), '2026-11-10', '2026-11-12');
insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until, revoked_at) values
  (pg_temp.d(2), pg_temp.e(3), '2026-11-10', '2026-11-12', '2026-11-11 00:00+08');

-- Triggers off for fixtures only (the DTR derivation triggers are not under test and would rewrite the fixture rows).
set local session_replication_role = replica;
insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, store_id, shift, type, submitted_at) values
  (pg_temp.e(101), pg_temp.u(5), pg_temp.d(2), null, 'DS', 'start', '2026-11-10 09:00+08'),
  (pg_temp.e(102), pg_temp.u(5), pg_temp.d(2), null, 'DS', 'start', '2026-11-10 09:00+08'),
  (pg_temp.e(102), pg_temp.u(5), pg_temp.d(2), null, 'DS', 'start', '2026-11-11 09:00+08'),
  (pg_temp.e(103), pg_temp.u(5), pg_temp.d(2), null, 'DS', 'start', '2026-11-11 09:00+08'),
  (pg_temp.e(104), pg_temp.u(5), pg_temp.d(2), null, 'DS', 'start', '2026-11-11 09:00+08'),
  (pg_temp.e(105), pg_temp.u(5), pg_temp.d(2), null, 'DS', 'start', '2026-11-13 15:00+08'),
  (pg_temp.e(110), pg_temp.u(5), pg_temp.d(2), null, 'DS', 'start', '2026-11-13 09:00+08'),
  (pg_temp.e(107), pg_temp.u(5), pg_temp.d(1), null, 'DS', 'start', '2026-11-11 09:00+08'),
  (pg_temp.e(108), pg_temp.u(5), pg_temp.d(3), null, 'DS', 'start', '2026-11-11 09:00+08'),
  (pg_temp.e(109), pg_temp.u(5), pg_temp.d(2), null, 'NS', 'start', '2026-11-12 23:30+08'),
  (pg_temp.e(111), pg_temp.u(5), pg_temp.d(2), null, 'DS', 'start', '2026-11-09 09:00+08');
-- g6: confirmed manual positive attendance (the DTR arm of v_uir_guard_attendance), no sound-off that day
insert into public.dtr_entries (guard_id, store_id, detachment_id, work_date, shift, status, hours_worked, hours_rendered, manually_edited_by, manually_edited_at, confirmed_by, confirmed_at) values
  (pg_temp.e(106), null, pg_temp.d(2), '2026-11-12', 'DS', 'present', 8, 8, pg_temp.u(4), '2026-11-12 18:00+08', pg_temp.u(4), '2026-11-12 19:00+08');
insert into public.guard_uirs (guard_id, submitted_by, store_id, detachment_id, incident_date) values
  (pg_temp.e(103), pg_temp.u(5), null, pg_temp.d(2), '2026-11-11 10:00+08'),
  (pg_temp.e(104), pg_temp.u(5), null, pg_temp.d(2), '2026-11-11 10:00+08'),
  (pg_temp.e(104), pg_temp.u(5), null, pg_temp.d(2), '2026-11-11 11:00+08'),
  (pg_temp.e(109), pg_temp.u(5), null, pg_temp.d(2), '2026-11-13 01:00+08');
set local session_replication_role = origin;

-- ---- baselines (the fixture really produces what the table above says) --------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"' || pg_temp.u(4) || '"}', true);
select is(pg_temp.sf(array[pg_temp.d(2)], '2026-11-09', '2026-11-13'), '1:1/0,2:2/0,3:0/1,5:1/0,6:1/0,9:0/1,10:1/0,11:1/0',
  'admin: every B guard with a lacking day; g4 (two UIRs) is never listed; g9''s post-midnight UIR counts for 11-12');
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"' || pg_temp.u(2) || '"}', true);
select is(pg_temp.sf(array[pg_temp.d(2)], '2026-11-09', '2026-11-13'), '1:1/0,2:2/0,3:0/1,5:1/0,6:1/0,9:0/1,10:1/0,11:1/0',
  'Y (SA of B): the same rows as the admin');

-- g9 (night tail, migration 20261219100300): guard_uirs' coverage arm now accepts a row whose date 12 h EARLIER is inside the window, exactly like the sound-off arm
-- (20261201100100), so a post-midnight UIR (< 08:00) filed the day AFTER the window's last day is visible to the coverer. Its night-shift start (the day before) is
-- visible too, so X's list agrees with the admin / owner SA: g9 is one_days=1, not zero_days=1 (before E this read '9:1/0').
-- ---- X covers B 11-10..11-12 -----------------------------------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"' || pg_temp.u(1) || '"}', true);
select is(pg_temp.sf(array[pg_temp.d(2)], '2026-11-10', '2026-11-12'), '1:1/0,2:2/0,3:0/1,6:1/0,9:0/1',
  'X (covering) asking B for the window: g1, g2, g3, g6 (DTR arm) arrive; g4 stays unlisted (its two UIRs are visible); g9 shows one_days=1 (the 12 h night tail)');
select is(pg_temp.sf(array[pg_temp.d(2)], '2026-11-09', '2026-11-13'), '1:1/0,2:2/0,3:0/1,6:1/0,9:0/1,10:1/0',
  'X asking B for a wider span: the start before the window (g11 11-09) and the afternoon after it (g5 11-13 15:00) are hidden by RLS, not by the call');
select is(pg_temp.sf(array[pg_temp.d(2)], '2026-11-13', '2026-11-13'), '10:1/0',
  'X asking B for the day after the window: only g10, a start before noon (the 12 h night-shift End tail of the sound-off arm; the app clamps p_to to the window, so it never asks)');
select is(pg_temp.sf(array[pg_temp.d(2)], '2026-11-01', '2026-11-09'), '',
  'X asking B for days before the window: nothing');
select is(pg_temp.sf(array[pg_temp.d(1), pg_temp.d(2), pg_temp.d(3)], '2026-11-10', '2026-11-12'), '1:1/0,2:2/0,3:0/1,6:1/0,7:1/0,9:0/1',
  'X asking A + B + C: own A (g7) and covered B arrive; C (g8, no scope, no window) does not');
select is(pg_temp.sf(array[pg_temp.d(1)], '2026-11-10', '2026-11-12'), '7:1/0', 'X asking only its own A: g7');
select is(pg_temp.sv(pg_temp.d(2), '2026-11-11'), '2:0,3:1,4:2',
  'X, v_uir_shortfall_daily (the Compliance board''s read) at B on a covered day: g2, g3, g4 with their UIR counts');
select is(pg_temp.sv(pg_temp.d(2), '2026-11-13'), '10:0', 'X, the view at B the day after the window: only the before-noon tail row (g10), never g5 (15:00)');

-- ---- Z: a revoked window on B, owns C --------------------------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"' || pg_temp.u(3) || '"}', true);
select is(pg_temp.sf(array[pg_temp.d(1), pg_temp.d(2), pg_temp.d(3)], '2026-11-09', '2026-11-13'), '8:1/0',
  'Z (revoked window on B): only its own C (g8); nothing of B or A even when asked');
select is(pg_temp.sv(pg_temp.d(2), '2026-11-11'), '', 'Z, the view at B: nothing');

-- ---- catalog ---------------------------------------------------------------------------------------------------------------------
reset role;
select is((select prosecdef from pg_proc where oid = 'public.uir_shortfall_by_guard(uuid[],uuid[],date,date,uuid,uuid,uuid[])'::regprocedure), false,
  'uir_shortfall_by_guard is SECURITY INVOKER (the coverage arms of the underlying tables decide the rows)');

select * from finish();
rollback;
