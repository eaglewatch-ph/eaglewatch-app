-- Proof for the row scope on the two caller-reachable streak RPCs (migration 20261201100300_streaks_row_scope.sql), executed as the REAL
-- session roles (`set local role` + request.jwt.claims). Run by `supabase test db`. Everything rolls back; synthetic fixtures only.
--
-- Plan: docs/plans/2026-11-14-sa-supervisor-rls-scope.md, Task 4. get_consecutive_streaks / get_current_duty_streaks (SECURITY DEFINER, read the
-- unscoped matview v_dtr_consecutive_streaks): the service path (no auth.uid()) and the admin tier are unchanged; any other authenticated
-- sa / supervisor gets only rows at detachments in viewer_scope_detachment_ids(), a null p_detachment_ids meaning that scope, an explicit list
-- being intersected with it, '{}' returning nothing. The streak NUMBERS still span all sites (owner: cross-site totals only).
--
-- Fixtures: detachments A, B. Guards (no login): g21 A 11-10,11-11 · g22 B 11-10,11-11 · g23 A 11-10 then B 11-11 · g24 B 11-10 then A 11-11
-- (so g24's A row carries a streak of 2 that includes a B day) · g25 null detachment 11-11.
-- Covering supervisors (R1-B2): u7 covers B on 11-11 only (+ a REVOKED window at A), u8 covers B on 11-10 only: a covered row stays visible on the
-- days inside a non-revoked window (work_date / latest_work_date), exactly as the dtr_entries read policy admits it.
-- Last block: a DAR filed at A by A's DC for a guard whose sound-off-derived row sits at B MOVES the row to A and records `overwritten` today
-- (DAR wins, owner 2026-11-14; the DAR-vs-DAR follow-up PR changes this deliberately).
begin;
create extension if not exists pgtap with schema extensions;
select plan(62);

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('27000000-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.e(n int) returns uuid language sql immutable as $$ select ('27000000-0000-4000-8000-0000000b' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.d(n int) returns uuid language sql immutable as $$ select ('27000000-0000-4000-8000-0000000d' || lpad(n::text, 4, '0'))::uuid $$;
-- the fixture guards' rows from get_consecutive_streaks as 'guard@detachment:date:streak' (sorted); `skip_det` true = the p_detachment_ids default
create function pg_temp.cs(p_guard uuid, p_dets uuid[] default null, p_use_dets boolean default true) returns text language plpgsql as $$
declare r text;
begin
  select coalesce(string_agg(right(s.guard_id::text, 2) || '@' || coalesce(right(s.detachment_id::text, 1), '-') || ':' || to_char(s.work_date, 'MM-DD') || ':' || s.duty_streak_days, ',' order by s.guard_id, s.work_date), '')
    into r
    from public.get_consecutive_streaks(p_guard, case when p_use_dets then p_dets else null end) s
   where s.guard_id::text like '27000000-0000-4000-8000-0000000b00%';
  return r;
end $$;
create function pg_temp.cd(p_dets uuid[] default null, p_guard uuid default null, p_use_dets boolean default true) returns text language plpgsql as $$
declare r text;
begin
  select coalesce(string_agg(right(s.guard_id::text, 2) || '@' || coalesce(right(s.detachment_id::text, 1), '-') || ':' || to_char(s.latest_work_date, 'MM-DD') || ':' || s.current_duty_streak, ',' order by s.guard_id), '')
    into r
    from public.get_current_duty_streaks(case when p_use_dets then p_dets else null end, p_guard) s
   where s.guard_id::text like '27000000-0000-4000-8000-0000000b00%';
  return r;
end $$;
-- SQLSTATE of calling a streak RPC (or 'ok')
create function pg_temp.st(p_sql text) returns text language plpgsql as $$ begin execute p_sql; return 'ok'; exception when others then return sqlstate; end $$;
grant execute on function pg_temp.u(int), pg_temp.e(int), pg_temp.d(int), pg_temp.cs(uuid, uuid[], boolean), pg_temp.cd(uuid[], uuid, boolean), pg_temp.st(text) to public;

-- ---- users: 1 DC of A · 2 SA of A · 3 inactive supervisor (has an A row) · 4 admin · 5 guard role · 6 covering-less unassigned supervisor
insert into auth.users (id, email, aud, role)
select pg_temp.u(n), 'pgtap-str-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 8) n;
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['supervisor'],      status = 'active'   where id in (pg_temp.u(1), pg_temp.u(6), pg_temp.u(7), pg_temp.u(8));
update public.profiles set roles = array['sa','supervisor'], status = 'active'   where id = pg_temp.u(2);
update public.profiles set roles = array['supervisor'],      status = 'inactive' where id = pg_temp.u(3);
update public.profiles set roles = array['admin'],           status = 'active'   where id = pg_temp.u(4);
update public.profiles set roles = array['guard'],           status = 'active'   where id = pg_temp.u(5);

insert into public.detachments (id, name, area, city, start_date) values
  (pg_temp.d(1), 'pgTAP STR A', 'NCR', 'Pgtap City', '2025-01-01'),
  (pg_temp.d(2), 'pgTAP STR B', 'NCR', 'Pgtap City', '2025-01-01');
insert into public.employees (id, employee_type, status, user_id, linked_user_ids) values
  (pg_temp.e(1), 'supervisor', 'on_duty', pg_temp.u(1), '{}'), (pg_temp.e(2), 'sa', 'on_duty', pg_temp.u(2), '{}'),
  (pg_temp.e(3), 'supervisor', 'on_duty', pg_temp.u(3), '{}'), (pg_temp.e(6), 'supervisor', 'on_duty', pg_temp.u(6), '{}'),
  (pg_temp.e(7), 'supervisor', 'on_duty', pg_temp.u(7), '{}'), (pg_temp.e(8), 'supervisor', 'on_duty', pg_temp.u(8), '{}');
insert into public.employees (id, employee_type, status, linked_user_ids) select pg_temp.e(n), 'guard', 'on_duty', '{}'::uuid[] from generate_series(21, 27) n;
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  (pg_temp.d(1), pg_temp.e(1), 'Detachment Commander'),
  (pg_temp.d(1), pg_temp.e(2), 'Security Assistant'),
  (pg_temp.d(1), pg_temp.e(3), 'Detachment Commander');
insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until, revoked_at) values
  (pg_temp.d(2), pg_temp.e(7), '2026-11-11', '2026-11-11', null),
  (pg_temp.d(1), pg_temp.e(7), '2026-11-10', '2026-11-11', now()),
  (pg_temp.d(2), pg_temp.e(8), '2026-11-10', '2026-11-10', null);

-- triggers off for the fixture inserts only (the DTR derivation is not under test); the DAR block below runs with them on
set local session_replication_role = replica;
insert into public.dtr_entries (guard_id, detachment_id, work_date, status) values
  (pg_temp.e(21), pg_temp.d(1), '2026-11-10', 'present'), (pg_temp.e(21), pg_temp.d(1), '2026-11-11', 'present'),
  (pg_temp.e(22), pg_temp.d(2), '2026-11-10', 'present'), (pg_temp.e(22), pg_temp.d(2), '2026-11-11', 'present'),
  (pg_temp.e(23), pg_temp.d(1), '2026-11-10', 'present'), (pg_temp.e(23), pg_temp.d(2), '2026-11-11', 'present'),
  (pg_temp.e(24), pg_temp.d(2), '2026-11-10', 'present'), (pg_temp.e(24), pg_temp.d(1), '2026-11-11', 'present'),
  (pg_temp.e(25), null,         '2026-11-11', 'present');
set local session_replication_role = origin;
refresh materialized view public.v_dtr_consecutive_streaks;

-- ---- SA of A (sa + supervisor, Security Assistant row at A) ------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"27000000-0000-4000-8000-0000000a0002","role":"authenticated"}', true);
select is(pg_temp.cs(null, null, false), '21@1:11-10:1,21@1:11-11:2,23@1:11-10:1,24@1:11-11:2',
  'SA of A, get_consecutive_streaks(null ids): A rows only; g24''s A row still counts its B day (streak 2: totals span sites)');
select is(pg_temp.cs(null, array[pg_temp.d(1), pg_temp.d(2)]), '21@1:11-10:1,21@1:11-11:2,23@1:11-10:1,24@1:11-11:2',
  'SA of A, ids {A,B}: intersected with the scope, A rows only');
select is(pg_temp.cs(null, array[pg_temp.d(2)]), '', 'SA of A, ids {B}: nothing');
select is(pg_temp.cs(null, '{}'::uuid[]), '', 'SA of A, ids {}: nothing');
select is(pg_temp.cs(pg_temp.e(22)), '', 'SA of A, p_guard_id of a B-only guard: nothing');
select is(pg_temp.cs(pg_temp.e(23), null, false), '23@1:11-10:1', 'SA of A, p_guard_id of a guard who worked both sites: only the A day');
select is(pg_temp.cs(pg_temp.e(25), null, false), '', 'SA of A, p_guard_id of a null-detachment guard: nothing');
select is(pg_temp.cd(null, null, false), '21@1:11-11:2,24@1:11-11:2', 'SA of A, get_current_duty_streaks(null ids): only guards whose latest day is at A (g23''s is at B)');
select is(pg_temp.cd(array[pg_temp.d(1), pg_temp.d(2)]), '21@1:11-11:2,24@1:11-11:2', 'SA of A, ids {A,B}: same');
select is(pg_temp.cd(array[pg_temp.d(2)]), '', 'SA of A, ids {B}: nothing');
select is(pg_temp.cd('{}'::uuid[]), '', 'SA of A, ids {}: nothing');
select is(pg_temp.cd(null, pg_temp.e(22), false), '', 'SA of A, p_guard_id of a B-only guard: nothing');
select is(pg_temp.cd(null, pg_temp.e(24), false), '24@1:11-11:2', 'SA of A, p_guard_id of g24 (latest day at A): the row, streak 2');

-- ---- DC of A: same scope; unassigned supervisor: nothing ---------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub":"27000000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select is(pg_temp.cs(null, null, false), '21@1:11-10:1,21@1:11-11:2,23@1:11-10:1,24@1:11-11:2', 'DC of A: A rows only');
select is(pg_temp.cd(null, null, false), '21@1:11-11:2,24@1:11-11:2', 'DC of A, current streaks: A guards only');
select set_config('request.jwt.claims', '{"sub":"27000000-0000-4000-8000-0000000a0006","role":"authenticated"}', true);
select is(pg_temp.cs(null, null, false), '', 'an unassigned supervisor: nothing from get_consecutive_streaks');
select is(pg_temp.cd(null, null, false), '', 'an unassigned supervisor: nothing from get_current_duty_streaks');

-- ---- covering supervisors (R1-B2) ---------------------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub":"27000000-0000-4000-8000-0000000a0007","role":"authenticated"}', true);
select is(pg_temp.cs(null, null, false), '22@2:11-11:2,23@2:11-11:2', 'a supervisor covering B on 11-11 only (+ a revoked A window): the B guard-days of 11-11, none of A or of 11-10');
select is(pg_temp.cd(null, null, false), '22@2:11-11:2,23@2:11-11:2', 'the same coverer, current streaks: the B guards whose latest day (11-11) is inside the window');
select is(pg_temp.cs(pg_temp.e(24), null, false), '', 'the same coverer, p_guard_id of g24 (B on 11-10, A on 11-11): nothing (11-10 is outside the window, A is revoked)');
select is(pg_temp.cs(null, array[pg_temp.d(1)]), '', 'the same coverer, ids {A}: nothing (revoked window)');
select set_config('request.jwt.claims', '{"sub":"27000000-0000-4000-8000-0000000a0008","role":"authenticated"}', true);
select is(pg_temp.cs(null, null, false), '22@2:11-10:1,24@2:11-10:1', 'a supervisor covering B on 11-10 only: just the 11-10 B guard-days (window ends before 11-11)');
select is(pg_temp.cd(null, null, false), '', 'the same coverer, current streaks: none (every B guard''s latest day is 11-11, outside the window)');
select set_config('request.jwt.claims', '{"sub":"27000000-0000-4000-8000-0000000a0002","role":"authenticated"}', true);
select is(pg_temp.cs(null, array[pg_temp.d(2)]), '', 'a plain SA of A (no coverage row): still nothing for B');
select is(pg_temp.st('select * from public.get_current_duty_streaks()'), 'ok', 'the SA of A can still call get_current_duty_streaks');

-- ---- gate unchanged: inactive / wrong role raise 42501 ------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub":"27000000-0000-4000-8000-0000000a0003","role":"authenticated"}', true);
select is(pg_temp.st('select * from public.get_consecutive_streaks()'), '42501', 'an INACTIVE supervisor: get_consecutive_streaks raises 42501');
select is(pg_temp.st('select * from public.get_current_duty_streaks()'), '42501', 'an INACTIVE supervisor: get_current_duty_streaks raises 42501');
select set_config('request.jwt.claims', '{"sub":"27000000-0000-4000-8000-0000000a0005","role":"authenticated"}', true);
select is(pg_temp.st('select * from public.get_consecutive_streaks()'), '42501', 'a plain guard: get_consecutive_streaks raises 42501 (unchanged)');

-- ---- admin tier and the service path are unchanged ---------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub":"27000000-0000-4000-8000-0000000a0004","role":"authenticated"}', true);
select is(pg_temp.cs(null, null, false), '21@1:11-10:1,21@1:11-11:2,22@2:11-10:1,22@2:11-11:2,23@1:11-10:1,23@2:11-11:2,24@2:11-10:1,24@1:11-11:2,25@-:11-11:1',
  'admin: every site, including the null-detachment row');
select is(pg_temp.cd(null, null, false), '21@1:11-11:2,22@2:11-11:2,23@2:11-11:2,24@1:11-11:2,25@-:11-11:1', 'admin, current streaks: every guard');
reset role;
-- service role: no request.jwt.claims sub -> auth.uid() is null -> today's unscoped behaviour (fatigue.ts, DutyPatternPanel, non_compliance_*)
select set_config('request.jwt.claims', '', true);
set local role service_role;
select is(pg_temp.cs(null, null, false), '21@1:11-10:1,21@1:11-11:2,22@2:11-10:1,22@2:11-11:2,23@1:11-10:1,23@2:11-11:2,24@2:11-10:1,24@1:11-11:2,25@-:11-11:1',
  'service call (no auth.uid()): every site, as before');
select is(pg_temp.cd(array[pg_temp.d(2)]), '22@2:11-11:2,23@2:11-11:2', 'service call, ids {B}: the B guards, as before');
reset role;

-- ---- DAR-wins regression pin (unchanged by this PR) -------------------------------------------------------------------------
-- g26 has a sound-off-derived row at B on 11-12. A's DC files a DAR at A for g26 that day: the row MOVES to A and an `overwritten` conflict is recorded.
insert into public.dtr_entries (guard_id, detachment_id, work_date, status, time_in, time_out, hours_worked, source)
values (pg_temp.e(26), pg_temp.d(2), '2026-11-12', 'present', '2026-11-12 08:00+08', '2026-11-12 20:00+08', 12, 'soundoff');
insert into public.detachment_posts (id, detachment_id, post_code, post_name) values ('27000000-0000-4000-8000-0000000f0001', pg_temp.d(1), 'P1', 'pgTAP STR post');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"27000000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select is(pg_temp.st($$ insert into public.dar_entries (detachment_id, post_id, work_date, shift, guard_id, status_code, time_in, time_out, draft_or_submitted)
  values ('27000000-0000-4000-8000-0000000d0001', '27000000-0000-4000-8000-0000000f0001', '2026-11-12', 'DS', '27000000-0000-4000-8000-0000000b0026', 'present',
          '2026-11-12 09:00+08', '2026-11-12 17:00+08', 'submitted') $$), 'ok', 'A''s DC files a submitted DAR at A for a guard recorded at B that day');
reset role;
select is((select detachment_id from public.dtr_entries where guard_id = pg_temp.e(26) and work_date = '2026-11-12'), pg_temp.d(1),
  'DAR wins: the guard''s B row moved to A (pinned; the DAR-vs-DAR follow-up PR changes this deliberately)');
select is((select source from public.dtr_entries where guard_id = pg_temp.e(26) and work_date = '2026-11-12'), 'dar', 'DAR wins: the row is now DAR-sourced');
select is((select count(*)::int from public.dtr_source_conflicts where guard_id = pg_temp.e(26) and work_date = '2026-11-12' and resolution = 'overwritten' and from_source = 'soundoff'), 1,
  'DAR wins: one `overwritten` conflict is recorded against the sound-off row');

-- ---- unfiled day off: the five start-evidence values and the statistic (20270314110000) ------------------------------------------------------
-- Production failures caught: a blank day within a week of a duty read as something else (or a filed absence read as a day off); a duty at another
-- site ignored, so a continuous run is split; a 7-day run after an unfiled day off missing from "Guards without a day off"; a rebuild that
-- leaves the matview readable by session roles.
-- Detachments C and E file DTR from 2025-01-01, F has no filing start. Guards 31-37: one run each starting on 2025-03-10. Guards 41-46: runs ending 2025-05-20.
insert into public.detachments (id, name, area, city, start_date, dtr_filing_start_date) values
  (pg_temp.d(3), 'pgTAP STR C', 'NCR', 'Pgtap City', '2025-01-01', '2025-01-01'),
  (pg_temp.d(5), 'pgTAP STR E', 'NCR', 'Pgtap City', '2025-01-01', '2025-01-01'),
  (pg_temp.d(6), 'pgTAP STR F', 'NCR', 'Pgtap City', '2025-01-01', null);
insert into public.employees (id, employee_type, status, linked_user_ids) select pg_temp.e(n), 'guard', 'on_duty', '{}'::uuid[] from unnest(array[31,32,33,34,35,36,37,41,42,43,44,45,46]) n;
set local session_replication_role = replica;
insert into public.dtr_entries (guard_id, detachment_id, work_date, status)
select pg_temp.e(v.g), pg_temp.d(v.det), v.day::date, v.st
  from (values
    (31, 3, '2025-03-09', 'day_off'), (31, 3, '2025-03-10', 'present'),
    (32, 6, '2025-03-07', 'present'), (32, 6, '2025-03-10', 'present'),
    (33, 3, '2025-03-08', 'present'), (33, 3, '2025-03-09', 'absent'),  (33, 3, '2025-03-10', 'present'),
    (34, 3, '2025-03-03', 'present'), (34, 3, '2025-03-10', 'present'),                                   -- 6 blank days
    (35, 3, '2025-03-02', 'present'), (35, 3, '2025-03-10', 'present'),                                   -- 7 blank days
    (36, 3, '2025-03-10', 'present'),                                                                     -- first duty ever
    (37, 3, '2025-03-07', 'present'), (37, 5, '2025-03-09', 'present'), (37, 3, '2025-03-10', 'present')  -- the day before was worked at E
  ) v(g, det, day, st);
-- statistic guards: 41 unfiled day off 7 days · 42 first-ever 7 days · 43 after a filed absence 7 days · 44 rested 7 days · 45 unfiled day off 6 days · 46 unknown 7 days
insert into public.dtr_entries (guard_id, detachment_id, work_date, status)
select pg_temp.e(v.g), pg_temp.d(v.det), date '2025-05-20' - o, 'present'
  from (values (41, 3, 7), (42, 3, 7), (43, 3, 7), (44, 3, 7), (45, 3, 6), (46, 6, 7)) v(g, det, days), generate_series(0, v.days - 1) o;
insert into public.dtr_entries (guard_id, detachment_id, work_date, status) values
  (pg_temp.e(41), pg_temp.d(3), '2025-05-12', 'present'),
  (pg_temp.e(43), pg_temp.d(3), '2025-05-13', 'absent'),
  (pg_temp.e(44), pg_temp.d(3), '2025-05-13', 'day_off'),
  (pg_temp.e(45), pg_temp.d(3), '2025-05-13', 'present');
set local session_replication_role = origin;
refresh materialized view public.v_dtr_consecutive_streaks;

create function pg_temp.ev(p_g int) returns text language sql as $$
  select s.duty_streak_days || ':' || s.streak_start_evidence || ':' || s.streak_bounded from public.v_dtr_consecutive_streaks s where s.guard_id = pg_temp.e(p_g) and s.work_date = '2025-03-10' $$;
select is(pg_temp.ev(31), '1:rested:true', 'evidence: a filed day off is rested, the only bounded value');
select is(pg_temp.ev(32), '1:unknown:false', 'evidence: a site with no filing start is unknown');
select is(pg_temp.ev(33), '1:absent:false', 'evidence: a filed absence is absent, never a day off');
select is(pg_temp.ev(34), '1:unfiled_off:false', 'evidence: 6 blank days after the last duty is still a day off that was not filed');
select is(pg_temp.ev(35), '1:after_break:false', 'evidence: 7 blank days after the last duty is after_break');
select is(pg_temp.ev(36), '1:after_break:false', 'evidence: the first duty ever is after_break');
select is(pg_temp.ev(37), '2:unfiled_off:false', 'evidence: a duty at another site the day before continues the run; the blank day is the one before it');
select is((select count(*)::int from public.v_dtr_consecutive_streaks s
            where s.guard_id::text like '27000000-0000-4000-8000-0000000b00%' and s.duty_streak_days is not null
              and s.streak_start_evidence is distinct from public.duty_streak_start_evidence(s.guard_id, s.work_date - s.duty_streak_days::int, s.detachment_id)),
  0, 'evidence: duty_streak_start_evidence() gives the matview''s answer on every fixture duty row');
select is(public.compute_gds_without_dayoff(date '2025-05-20'), 4,
  'statistic: 7-day runs after an unfiled day off, a first duty, a filed absence and a rest day count; a 6-day run and an unknown start do not');
select ok(not has_table_privilege('authenticated', 'public.v_dtr_consecutive_streaks', 'select') and not has_table_privilege('anon', 'public.v_dtr_consecutive_streaks', 'select')
          and not has_table_privilege('authenticated', 'public.v_dtr_duty_streak_current', 'select') and not has_table_privilege('anon', 'public.v_dtr_duty_streak_current', 'select'),
  'grants: no session role can read the streak matview or the current-streak view');
select ok(has_table_privilege('service_role', 'public.v_dtr_consecutive_streaks', 'select') and has_table_privilege('service_role', 'public.v_dtr_duty_streak_current', 'select'),
  'grants: service_role can read both');
select ok((select 'security_invoker=true' = any(c.reloptions) from pg_class c where c.oid = 'public.v_dtr_duty_streak_current'::regclass),
  'grants: the current-streak view stays security_invoker');

-- ---- below the admin tier a blank day and a filed absence read the same (20270314110000) ------------------------------------------------------
-- Production failure caught: a viewer below the admin tier learns from either streak RPC (value or p_evidence_in filter) that a guard was filed
-- absent, at a site they cannot read or at their own, because a blank day reads differently. Guards with one duty on 03-10 (47: 04-10):
-- 38 absent A, duty A · 39 absent B, duty A · 40 absent B, duty B (u7 covers B on both days) · 47 absent B, duty B (u8 covers the duty day only) ·
-- 48 blank day, duty A · 49 first duty, A · 50 absent B at the end of a long break, duty A · 51 rest day, duty A · 52 before A was filing ·
-- 53 blank day, duty B · 54 duty 03-09, day off 03-10 (no current streak: only the last section reads it).
update public.detachments set dtr_filing_start_date = '2025-01-01' where id in (pg_temp.d(1), pg_temp.d(2));
insert into public.employees (id, employee_type, status, linked_user_ids) select pg_temp.e(n), 'guard', 'on_duty', '{}'::uuid[] from unnest(array[38,39,40,47,48,49,50,51,52,53,54]) n;
insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until, revoked_at) values
  (pg_temp.d(2), pg_temp.e(7), '2025-03-09', '2025-03-10', null),
  (pg_temp.d(2), pg_temp.e(8), '2025-04-10', '2025-04-10', null);
set local session_replication_role = replica;
insert into public.dtr_entries (guard_id, detachment_id, work_date, status) values
  (pg_temp.e(38), pg_temp.d(1), '2025-03-09', 'absent'), (pg_temp.e(38), pg_temp.d(1), '2025-03-10', 'present'),
  (pg_temp.e(39), pg_temp.d(2), '2025-03-09', 'absent'), (pg_temp.e(39), pg_temp.d(1), '2025-03-10', 'present'),
  (pg_temp.e(40), pg_temp.d(2), '2025-03-09', 'absent'), (pg_temp.e(40), pg_temp.d(2), '2025-03-10', 'present'),
  (pg_temp.e(47), pg_temp.d(2), '2025-04-09', 'absent'), (pg_temp.e(47), pg_temp.d(2), '2025-04-10', 'present'),
  (pg_temp.e(48), pg_temp.d(1), '2025-03-08', 'present'), (pg_temp.e(48), pg_temp.d(1), '2025-03-10', 'present'),
  (pg_temp.e(49), pg_temp.d(1), '2025-03-10', 'present'),
  (pg_temp.e(50), pg_temp.d(1), '2025-03-01', 'present'), (pg_temp.e(50), pg_temp.d(2), '2025-03-09', 'absent'), (pg_temp.e(50), pg_temp.d(1), '2025-03-10', 'present'),
  (pg_temp.e(51), pg_temp.d(1), '2025-03-09', 'day_off'), (pg_temp.e(51), pg_temp.d(1), '2025-03-10', 'present'),
  (pg_temp.e(52), pg_temp.d(1), '2024-12-01', 'present'),
  (pg_temp.e(53), pg_temp.d(2), '2025-03-08', 'present'), (pg_temp.e(53), pg_temp.d(2), '2025-03-10', 'present'),
  (pg_temp.e(54), pg_temp.d(1), '2025-03-09', 'present'), (pg_temp.e(54), pg_temp.d(1), '2025-03-10', 'day_off');
set local session_replication_role = origin;
refresh materialized view public.v_dtr_consecutive_streaks;

-- the evidence on the guard's latest duty row the caller gets from each RPC ('null' = returned as NULL, '' = no row)
create function pg_temp.rev(p_g int) returns text language sql as $$
  select coalesce((select coalesce(s.streak_start_evidence, 'null') from public.get_consecutive_streaks(pg_temp.e(p_g)) s order by s.work_date desc limit 1), '') $$;
create function pg_temp.cur(p_g int, p_in text[] default null) returns text language sql as $$
  select coalesce(string_agg(coalesce(s.streak_start_evidence, 'null'), ','), '') from public.get_current_duty_streaks(null, pg_temp.e(p_g), null, null, null, p_in) s $$;
-- 'guard=value' for each guard asked about, from either function
create function pg_temp.revs(p_gs int[]) returns text language sql as $$
  select string_agg(g || '=' || pg_temp.rev(g), ' ' order by g) from unnest(p_gs) g $$;
create function pg_temp.curs(p_gs int[], p_in text[] default null) returns text language sql as $$
  select string_agg(g || '=' || pg_temp.cur(g, p_in), ' ' order by g) from unnest(p_gs) g $$;
grant execute on function pg_temp.rev(int), pg_temp.cur(int, text[]), pg_temp.revs(int[]), pg_temp.curs(int[], text[]) to public;

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"27000000-0000-4000-8000-0000000a0002","role":"authenticated"}', true);
select is(pg_temp.revs(array[38,39,48,49,50,51,52]), '38=no_duty 39=no_duty 48=no_duty 49=no_duty 50=no_duty 51=rested 52=unknown',
  'SA of A, get_consecutive_streaks: absent at own or another site, blank day, first duty and absence after a long break all read no_duty; rested and unknown stay');
select is(pg_temp.curs(array[38,39,48,49,50,51,52]), '38=no_duty 39=no_duty 48=no_duty 49=no_duty 50=no_duty 51=rested 52=unknown',
  'SA of A, get_current_duty_streaks: the same answers');
select is(pg_temp.curs(array[38,39,48,49,50], array['absent','after_break','unfiled_off']), '38= 39= 48= 49= 50=',
  'SA of A, p_evidence_in on the stored values finds none of them');
select is(pg_temp.curs(array[38,39,48,49,50,51], array['no_duty']), '38=no_duty 39=no_duty 48=no_duty 49=no_duty 50=no_duty 51=',
  'SA of A, p_evidence_in {no_duty} finds the hidden absence and the blank day alike');
select set_config('request.jwt.claims', '{"sub":"27000000-0000-4000-8000-0000000a0007","role":"authenticated"}', true);
select is(pg_temp.revs(array[40,53]), '40=no_duty 53=no_duty', 'a coverer, get_consecutive_streaks: a covered absence and a blank day read the same');
select is(pg_temp.curs(array[40,53], array['no_duty']), '40=no_duty 53=no_duty', 'a coverer, get_current_duty_streaks: the same, and filterable by no_duty');
select set_config('request.jwt.claims', '{"sub":"27000000-0000-4000-8000-0000000a0008","role":"authenticated"}', true);
select is(pg_temp.rev(47) || ',' || pg_temp.cur(47), 'no_duty,no_duty', 'a coverer whose window holds the duty day but not the absent day gets no_duty from both');
select set_config('request.jwt.claims', '{"sub":"27000000-0000-4000-8000-0000000a0004","role":"authenticated"}', true);
select is(pg_temp.revs(array[38,39,48,49,50,51,52]), '38=absent 39=absent 48=unfiled_off 49=after_break 50=absent 51=rested 52=unknown',
  'admin, get_consecutive_streaks: the stored values');
select is(pg_temp.curs(array[38,39,48,49,50,51,52]), '38=absent 39=absent 48=unfiled_off 49=after_break 50=absent 51=rested 52=unknown',
  'admin, get_current_duty_streaks: the stored values');
select is(pg_temp.curs(array[39,48], array['absent']), '39=absent 48=', 'admin: p_evidence_in {absent} finds the absence and not the blank day');
reset role;

-- ---- the index walk against the view it stands for (issue 648) ----------------------------------------------------------------
-- get_current_duty_streaks reads the matview guard by guard; v_dtr_duty_streak_current is the same rule read the plain way. The claims are
-- still the admin's (u4), who gets every guard with the stored evidence. Production failures caught: the walk skips a guard, or returns an
-- older duty row for a guard now on a day off (g54).
select isnt_empty('select * from public.v_dtr_duty_streak_current', 'current streaks: the compared set is not empty');
select is((select string_agg(coalesce(s.duty_streak_days::text, 'off'), ',' order by s.work_date)
             from public.v_dtr_consecutive_streaks s where s.guard_id = pg_temp.e(54)),
  '1,off', 'current streaks: g54 has a duty day and then a day off, so it has no current streak');
select bag_eq(
  'select * from public.get_current_duty_streaks()',
  'select * from public.v_dtr_duty_streak_current',
  'current streaks, one call for every guard: the rows and columns of v_dtr_duty_streak_current');
select bag_eq(
  $$ select s.* from (select distinct guard_id from public.v_dtr_consecutive_streaks) g
      cross join lateral public.get_current_duty_streaks(null, g.guard_id) s $$,
  'select * from public.v_dtr_duty_streak_current',
  'current streaks, every guard asked for alone: the same rows');

select * from finish();
rollback;
