-- RLS proof for the row scope on public.guard_soundoffs, public.dtr_entries and their audit side tables (migration
-- 20261201100100_soundoffs_dtr_row_scope.sql), executed as the REAL session roles (`set local role` + request.jwt.claims). Run by
-- `supabase test db`. Everything rolls back; synthetic fixtures only (.invalid addresses, fixed UUIDs).
--
-- Plan: docs/plans/2026-11-14-sa-supervisor-rls-scope.md, Task 2. Predicate P(row, row_date):
--   admin tier  OR  detachment_id in the caller's scope  OR  (detachment_id is null AND store_id in the caller's stores)
--   OR  a coverage window of the caller covers the row's date (sound-offs also accept the 12 h night-shift tail)
-- plus the own arms: sound-off `submitted_by = auth.uid()`; DTR `guard_id` = the caller's own employee (sa / supervisor accounts only).
--
-- Fixtures: detachments A, B (both of head client HC); store S (no detachment, no client).
--   sound-offs  501 g1@A 11-11 · 502 g2@A 11-11 · 503 g2@B 11-12 · 504 B 11-10 · 505 B 11-09 · 506 B 11-12 23:30 · 507 B 11-13 00:30
--               508 B 11-13 06:00 · 509 B 11-13 13:00 · 510 null det, store S · 511 null det null store · 512 B 11-11 by the guard user
--               513 B 11-09 23:30 (g1 is homed at B but its row is filed at A: a borrowed guard; g2 alternates A/B days)
--   dtr rows    601 g1@A 11-11 · 602 g2@A 11-11 · 603 g2@B 11-12 · 604 B 11-10 · 605 B 11-09 · 606 B 11-12 · 607 B 11-13
--               608 null det, store S · 609 null det null store · 610 the SA's OWN employee @B 11-11 · 611 the guard user's employee @B 11-11
begin;
create extension if not exists pgtap with schema extensions;
select plan(125);

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('26200000-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.e(n int) returns uuid language sql immutable as $$ select ('26200000-0000-4000-8000-0000000b' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.d(n int) returns uuid language sql immutable as $$ select ('26200000-0000-4000-8000-0000000d' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.so() returns text language sql stable as $$
  select coalesce(string_agg(right(id::text, 3), ',' order by id), '') from public.guard_soundoffs where id::text like '26200000-0000-4000-8000-0000000%' $$;
create function pg_temp.dtr() returns text language sql stable as $$
  select coalesce(string_agg(right(id::text, 3), ',' order by id), '') from public.dtr_entries where id::text like '26200000-0000-4000-8000-0000000%' $$;
create function pg_temp.so_audit() returns text language sql stable as $$
  select coalesce(string_agg(right(soundoff_id::text, 3), ',' order by soundoff_id), '') from public.guard_soundoff_audit where soundoff_id::text like '26200000-0000-4000-8000-0000000%' $$;
create function pg_temp.dtr_cells() returns text language sql stable as $$
  select coalesce(string_agg(right(id::text, 3), ',' order by id), '') from public.dtr_entries where id = '26200000-0000-4000-8000-000000000619' $$;
grant execute on function pg_temp.dtr_cells() to public;
create function pg_temp.dtr_audit() returns text language sql stable as $$
  select coalesce(string_agg(right(dtr_entry_id::text, 3), ',' order by dtr_entry_id), '') from public.dtr_confirmation_audit where dtr_entry_id::text like '26200000-0000-4000-8000-0000000%' $$;
create function pg_temp.reviews() returns text language sql stable as $$
  select coalesce(string_agg(right(dtr_entry_id::text, 3), ',' order by dtr_entry_id), '') from public.sa_coverup_reviews where dtr_entry_id::text like '26200000-0000-4000-8000-0000000%' $$;
-- run a statement as the current role, return its SQLSTATE or 'ok'
create function pg_temp.st(p_sql text) returns text language plpgsql as $$ begin execute p_sql; return 'ok'; exception when others then return sqlstate; end $$;
-- rows an UPDATE / DELETE of a DTR row touched (0 = the policy hid it)
create function pg_temp.upd_dtr(p_id text) returns int language plpgsql as $$ declare n int; begin update public.dtr_entries set status = 'present' where id = p_id::uuid; get diagnostics n = row_count; return n; end $$;
create function pg_temp.del_dtr(p_id text) returns int language plpgsql as $$ declare n int; begin delete from public.dtr_entries where id = p_id::uuid; get diagnostics n = row_count; return n; end $$;
grant execute on function pg_temp.u(int), pg_temp.e(int), pg_temp.d(int), pg_temp.so(), pg_temp.dtr(), pg_temp.so_audit(), pg_temp.dtr_audit(), pg_temp.reviews(),
  pg_temp.st(text), pg_temp.upd_dtr(text), pg_temp.del_dtr(text) to public;

-- ---- users -------------------------------------------------------------------------------------------------------------------
-- 1 DC of A · 2 DC of B · 3 SA of A · 4 alias login of 3 · 5 head SA of HC · 6 SA2 (store S) · 7 guard · 8 admin · 9 super_admin · 10 dept manager
-- 11 unassigned supervisor · 12 inactive SA · 13 inactive admin · 14 covering supervisor of B (11-10..11-12) · 15 stripped (roles {guard}, keeps coverage) · 16 filer
insert into auth.users (id, email, aud, role)
select pg_temp.u(n), 'pgtap-sdr-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 16) n;
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['supervisor'],      status = 'active'   where id in (pg_temp.u(1), pg_temp.u(2), pg_temp.u(11), pg_temp.u(14));
update public.profiles set roles = array['sa','supervisor'], status = 'active'   where id in (pg_temp.u(3), pg_temp.u(4), pg_temp.u(6));
update public.profiles set roles = array['sa'],              status = 'active'   where id = pg_temp.u(5);
update public.profiles set roles = array['guard'],           status = 'active'   where id in (pg_temp.u(7), pg_temp.u(15), pg_temp.u(16));
update public.profiles set roles = array['admin'],           status = 'active'   where id = pg_temp.u(8);
update public.profiles set roles = array['super_admin'],     status = 'active'   where id = pg_temp.u(9);
update public.profiles set roles = array['department_manager'], status = 'active' where id = pg_temp.u(10);
update public.profiles set roles = array['sa','supervisor'], status = 'inactive' where id = pg_temp.u(12);
update public.profiles set roles = array['admin'],           status = 'inactive' where id = pg_temp.u(13);

insert into public.clients (id, name) values ('26200000-0000-4000-8000-0000000c0001', 'pgTAP SDR head client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  (pg_temp.d(1), 'pgTAP SDR A', 'NCR', 'Pgtap City', '26200000-0000-4000-8000-0000000c0001', '2025-01-01'),
  (pg_temp.d(2), 'pgTAP SDR B', 'NCR', 'Pgtap City', '26200000-0000-4000-8000-0000000c0001', '2025-01-01');
insert into public.stores (id, name, area, client_id, detachment_id) values ('26200000-0000-4000-8000-0000000e0001', 'pgTAP SDR store S', 'NCR', null, null);
-- employees: 1..15 = the user accounts, 21..30 = guards without a login
insert into public.employees (id, employee_type, status, user_id, linked_user_ids)
select pg_temp.e(n), case when n in (3, 5, 6, 12) then 'sa' when n in (7) then 'guard' else 'supervisor' end, 'on_duty', pg_temp.u(n),
       case when n = 3 then array[pg_temp.u(4)] else '{}'::uuid[] end
  from generate_series(1, 15) n where n not in (4, 8, 9, 10, 13);
insert into public.employees (id, employee_type, status, linked_user_ids) select pg_temp.e(n), 'guard', 'on_duty', '{}'::uuid[] from generate_series(21, 30) n;
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  (pg_temp.d(1), pg_temp.e(1), 'Detachment Commander'),
  (pg_temp.d(2), pg_temp.e(2), 'Detachment Commander'),
  (pg_temp.d(1), pg_temp.e(3), 'Security Assistant'),
  (pg_temp.d(2), pg_temp.e(12), 'Security Assistant');
insert into public.sa_store_assignments (sa_id, store_id) values (pg_temp.e(6), '26200000-0000-4000-8000-0000000e0001');
insert into public.sa_client_heads (employee_id, client_id) values (pg_temp.e(5), '26200000-0000-4000-8000-0000000c0001');
insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until) values
  (pg_temp.d(2), pg_temp.e(14), '2026-11-10', '2026-11-12'),
  (pg_temp.d(2), pg_temp.e(15), '2026-11-10', '2026-11-12');

-- guards: 21 = g1 (borrowed, homed at B) · 22 = g2 (alternates A/B) · 23 g3 (store S) · 24 g4 (null/null) · 25 g5 · 26 g6 · 27 g7 · 28 g8 · 29 g9 · 30 g10
-- Triggers off for fixtures only (the DTR derivation triggers are not under test and would rewrite the fixture rows).
set local session_replication_role = replica;
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, store_id, shift, type, submitted_at) values
  ('26200000-0000-4000-8000-000000000501', pg_temp.e(21), pg_temp.u(16), pg_temp.d(1), null, 'DS', 'start', '2026-11-11 09:00+08'),
  ('26200000-0000-4000-8000-000000000502', pg_temp.e(22), pg_temp.u(16), pg_temp.d(1), null, 'DS', 'start', '2026-11-11 09:00+08'),
  ('26200000-0000-4000-8000-000000000503', pg_temp.e(22), pg_temp.u(16), pg_temp.d(2), null, 'DS', 'start', '2026-11-12 09:00+08'),
  ('26200000-0000-4000-8000-000000000504', pg_temp.e(25), pg_temp.u(16), pg_temp.d(2), null, 'DS', 'start', '2026-11-10 10:00+08'),
  ('26200000-0000-4000-8000-000000000505', pg_temp.e(27), pg_temp.u(16), pg_temp.d(2), null, 'DS', 'start', '2026-11-09 10:00+08'),
  ('26200000-0000-4000-8000-000000000506', pg_temp.e(26), pg_temp.u(16), pg_temp.d(2), null, 'NS', 'start', '2026-11-12 23:30+08'),
  ('26200000-0000-4000-8000-000000000507', pg_temp.e(26), pg_temp.u(16), pg_temp.d(2), null, 'NS', 'end',   '2026-11-13 00:30+08'),
  ('26200000-0000-4000-8000-000000000508', pg_temp.e(28), pg_temp.u(16), pg_temp.d(2), null, 'NS', 'end',   '2026-11-13 06:00+08'),
  ('26200000-0000-4000-8000-000000000509', pg_temp.e(28), pg_temp.u(16), pg_temp.d(2), null, 'DS', 'start', '2026-11-13 13:00+08'),
  ('26200000-0000-4000-8000-000000000510', pg_temp.e(23), pg_temp.u(16), null, '26200000-0000-4000-8000-0000000e0001', 'DS', 'start', '2026-06-25 09:00+08'),
  ('26200000-0000-4000-8000-000000000511', pg_temp.e(24), pg_temp.u(16), null, null, 'DS', 'start', '2026-06-25 09:00+08'),
  ('26200000-0000-4000-8000-000000000512', pg_temp.e(30), pg_temp.u(7),  pg_temp.d(2), null, 'DS', 'start', '2026-11-11 09:00+08'),
  ('26200000-0000-4000-8000-000000000513', pg_temp.e(29), pg_temp.u(16), pg_temp.d(2), null, 'NS', 'start', '2026-11-09 23:30+08');
insert into public.dtr_entries (id, guard_id, detachment_id, store_id, work_date, status) values
  ('26200000-0000-4000-8000-000000000601', pg_temp.e(21), pg_temp.d(1), null, '2026-11-11', 'present'),
  ('26200000-0000-4000-8000-000000000602', pg_temp.e(22), pg_temp.d(1), null, '2026-11-11', 'present'),
  ('26200000-0000-4000-8000-000000000603', pg_temp.e(22), pg_temp.d(2), null, '2026-11-12', 'present'),
  ('26200000-0000-4000-8000-000000000604', pg_temp.e(25), pg_temp.d(2), null, '2026-11-10', 'present'),
  ('26200000-0000-4000-8000-000000000605', pg_temp.e(27), pg_temp.d(2), null, '2026-11-09', 'present'),
  ('26200000-0000-4000-8000-000000000606', pg_temp.e(26), pg_temp.d(2), null, '2026-11-12', 'present'),
  ('26200000-0000-4000-8000-000000000607', pg_temp.e(28), pg_temp.d(2), null, '2026-11-13', 'present'),
  ('26200000-0000-4000-8000-000000000608', pg_temp.e(23), null, '26200000-0000-4000-8000-0000000e0001', '2026-06-25', 'present'),
  ('26200000-0000-4000-8000-000000000609', pg_temp.e(24), null, null, '2026-06-25', 'present'),
  ('26200000-0000-4000-8000-000000000610', pg_temp.e(3),  pg_temp.d(2), null, '2026-11-11', 'present'),
  ('26200000-0000-4000-8000-000000000611', pg_temp.e(7),  pg_temp.d(2), null, '2026-11-11', 'present'),
  ('26200000-0000-4000-8000-000000000612', pg_temp.e(28), pg_temp.d(2), null, '2026-11-14', 'present'),
  ('26200000-0000-4000-8000-000000000613', pg_temp.e(6),  pg_temp.d(2), null, '2026-11-14', 'present');
-- audit side rows: a sound-off audit for 501 (A) and 503 (B); a confirmation audit + a cover-up review for 601 (A), 603 (B) and 610 (the SA's own B row)
insert into public.guard_soundoff_audit (soundoff_id) values ('26200000-0000-4000-8000-000000000501'), ('26200000-0000-4000-8000-000000000503');
-- #2968 fixture correction (no assertion changed): replica mode skips the stamping triggers, so the rows carry the stamp the real triggers write = the cell's site at the time.
-- 612 and 613 are cells that MOVED A -> B after their history was recorded: the history is stamped A while the cell now sits at B.
-- (R4-B1: the policies read recorded_detachment_id, the stamp the trigger writes next to the displayed detachment_id: the fixture sets both.)
insert into public.dtr_confirmation_audit (dtr_entry_id, detachment_id, recorded_detachment_id, work_date, action) values
  ('26200000-0000-4000-8000-000000000601', pg_temp.d(1), pg_temp.d(1), '2026-11-11', 'confirmed'), ('26200000-0000-4000-8000-000000000603', pg_temp.d(2), pg_temp.d(2), '2026-11-12', 'confirmed'),
  ('26200000-0000-4000-8000-000000000610', pg_temp.d(2), pg_temp.d(2), '2026-11-11', 'confirmed'),
  ('26200000-0000-4000-8000-000000000612', pg_temp.d(1), pg_temp.d(1), '2026-11-14', 'confirmed'), ('26200000-0000-4000-8000-000000000613', pg_temp.d(1), pg_temp.d(1), '2026-11-14', 'confirmed');
insert into public.sa_coverup_reviews (dtr_entry_id, recorded_detachment_id) values
  ('26200000-0000-4000-8000-000000000601', pg_temp.d(1)), ('26200000-0000-4000-8000-000000000603', pg_temp.d(2)), ('26200000-0000-4000-8000-000000000610', pg_temp.d(2)),
  ('26200000-0000-4000-8000-000000000612', pg_temp.d(1)), ('26200000-0000-4000-8000-000000000613', pg_temp.d(1));
set local session_replication_role = origin;

-- ---- policy shape ----------------------------------------------------------------------------------------------------------
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'guard_soundoffs' and policyname = 'guard_soundoffs: read own or higher'
            and qual like '%is_active_user%' and qual like '%is_admin_tier%' and qual like '%viewer_scope_detachment_ids%' and qual like '%viewer_scope_store_ids%'
            and qual like '%viewer_coverage_detachment_ids%' and qual like '%viewer_coverage_window_froms%' and qual not like '%viewer_covers(%' and qual not like '%supervisor%'), 1,
  'the sound-off read policy uses the viewer helpers and no longer names the supervisor role');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'dtr_entries' and cmd in ('SELECT', 'INSERT', 'UPDATE', 'DELETE')
            and (coalesce(qual, '') || coalesce(with_check, '')) like '%viewer_scope_detachment_ids%'), 4,
  'all four DTR policies (read, insert, update, delete) use the scope helper');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'dtr_entries' and (coalesce(qual, '') || coalesce(with_check, '')) like '%ARRAY[''sa''%'), 0,
  'no DTR policy keeps the role-wide sa/supervisor/admin arm');

-- ---- sound-offs: who sees what ---------------------------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select is(pg_temp.so(), '501,502', 'a DC of A reads the A sound-offs only (the borrowed and the alternating guard''s A rows), no B, no null-detachment rows');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0002","role":"authenticated"}', true);
select is(pg_temp.so(), '503,504,505,506,507,508,509,512,513', 'a DC of B reads every B row, but not the borrowed guard''s A row (501) nor the alternating guard''s A day (502)');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0003","role":"authenticated"}', true);
select is(pg_temp.so(), '501,502', 'an SA of A (SA + supervisor roles) reads the A rows only: the supervisor role no longer widens it');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0004","role":"authenticated"}', true);
select is(pg_temp.so(), '501,502', 'the linked (alias) login of that SA reads the same rows');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0005","role":"authenticated"}', true);
select is(pg_temp.so(), '501,502,503,504,505,506,507,508,509,512,513', 'a head SA of the client (no personal assignment) reads A + B, not the null-detachment rows');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0006","role":"authenticated"}', true);
select is(pg_temp.so(), '510', 'an SA assigned to the null-detachment store S reads only the store-S row (store arm applies when detachment_id is null)');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0007","role":"authenticated"}', true);
select is(pg_temp.so(), '512', 'a guard reads their own sound-offs (submitted_by) and nothing else');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0008","role":"authenticated"}', true);
select is(pg_temp.so(), '501,502,503,504,505,506,507,508,509,510,511,512,513', 'an admin reads every sound-off');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0009","role":"authenticated"}', true);
select is(pg_temp.so(), '501,502,503,504,505,506,507,508,509,510,511,512,513', 'a super_admin (no literal admin) reads every sound-off');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0010","role":"authenticated"}', true);
select is(pg_temp.so(), '501,502,503,504,505,506,507,508,509,510,511,512,513', 'a department_manager (no literal admin) reads every sound-off');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0011","role":"authenticated"}', true);
select is(pg_temp.so(), '', 'an unassigned supervisor reads nothing');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0012","role":"authenticated"}', true);
select is(pg_temp.so(), '', 'an INACTIVE SA with a scope reads nothing');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0013","role":"authenticated"}', true);
select is(pg_temp.so(), '', 'an INACTIVE admin reads nothing');
-- covering supervisor of B, days 11-10..11-12
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0014","role":"authenticated"}', true);
select is(pg_temp.so(), '503,504,506,507,508,512', 'a covering supervisor of B reads B rows dated inside the window (incl. 23:30 on the last day and the 12 h night-shift tail: 00:30 and 06:00 the morning after), not d1-1, 13:00 after, nor 23:30 on d1-1');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0015","role":"authenticated"}', true);
select is(pg_temp.so() || '|' || pg_temp.dtr(), '|', 'an active account whose roles were stripped to {guard} reads nothing though its coverage row is kept');
reset role;
set local role anon;
select throws_ok($$ select count(*) from public.guard_soundoffs $$, '42501', null, 'anon cannot read sound-offs');
reset role;

-- ---- DTR: who sees what ----------------------------------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select is(pg_temp.dtr(), '601,602', 'a DC of A reads the A DTR rows only');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0002","role":"authenticated"}', true);
select is(pg_temp.dtr(), '603,604,605,606,607,610,611,612,613', 'a DC of B reads the B DTR rows, not the borrowed guard''s A row nor the alternating guard''s A day');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0003","role":"authenticated"}', true);
select is(pg_temp.dtr(), '601,602,610', 'an SA of A reads A DTR rows plus their OWN cover-up row at B (guard_id = their employee)');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0004","role":"authenticated"}', true);
select is(pg_temp.dtr(), '601,602,610', 'the linked (alias) login reads the same DTR rows incl. the primary''s own row');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0005","role":"authenticated"}', true);
select is(pg_temp.dtr(), '601,602,603,604,605,606,607,610,611,612,613', 'a head SA reads A + B DTR rows, not the null-detachment rows');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0006","role":"authenticated"}', true);
select is(pg_temp.dtr(), '608,613', 'SA2 reads the store-S DTR row and their own row (613)');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0007","role":"authenticated"}', true);
select is(pg_temp.dtr(), '', 'a plain guard reads NO DTR rows, not even their own (unchanged: guards gain no DTR read)');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0008","role":"authenticated"}', true);
select is(pg_temp.dtr(), '601,602,603,604,605,606,607,608,609,610,611,612,613', 'an admin reads every DTR row');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0009","role":"authenticated"}', true);
select is(pg_temp.dtr(), '601,602,603,604,605,606,607,608,609,610,611,612,613', 'a super_admin reads every DTR row');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0010","role":"authenticated"}', true);
select is(pg_temp.dtr(), '601,602,603,604,605,606,607,608,609,610,611,612,613', 'a department_manager reads every DTR row');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0011","role":"authenticated"}', true);
select is(pg_temp.dtr(), '', 'an unassigned supervisor reads no DTR rows');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0012","role":"authenticated"}', true);
select is(pg_temp.dtr(), '', 'an INACTIVE SA reads no DTR rows');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0013","role":"authenticated"}', true);
select is(pg_temp.dtr(), '', 'an INACTIVE admin reads no DTR rows');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0014","role":"authenticated"}', true);
select is(pg_temp.dtr(), '603,604,606,610,611', 'a covering supervisor of B reads B DTR rows by work_date inside the window (no night-shift tail on DTR: 11-13 is out)');
reset role;
set local role anon;
select throws_ok($$ select count(*) from public.dtr_entries $$, '42501', null, 'anon cannot read DTR rows');
reset role;

-- ---- audit side tables follow their parent's scope AND the site the history was recorded at (#2968: a cell that moved hands its old site's history to nobody new) --------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0003","role":"authenticated"}', true);
select is(pg_temp.so_audit(), '501', 'an SA of A reads the sound-off audit of A parents only');
select is(pg_temp.dtr_audit(), '601,610', 'an SA of A reads the DTR confirmation audit of A parents and of their own row only');
select is(pg_temp.reviews(), '601,610', 'an SA of A reads the cover-up reviews of A parents and of their own row only');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0002","role":"authenticated"}', true);
select is(pg_temp.so_audit() || '|' || pg_temp.dtr_audit() || '|' || pg_temp.reviews(), '503|603,610|603,610', 'a DC of B reads the audit rows of B parents only');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0007","role":"authenticated"}', true);
select is(pg_temp.so_audit() || '|' || pg_temp.dtr_audit() || '|' || pg_temp.reviews(), '||', 'a plain guard reads no audit rows (no parent visible)');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0008","role":"authenticated"}', true);
select is(pg_temp.so_audit() || '|' || pg_temp.dtr_audit() || '|' || pg_temp.reviews(), '501,503|601,603,610,612,613|601,603,610,612,613', 'an admin reads every audit row');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0010","role":"authenticated"}', true);
select is(pg_temp.so_audit() || '|' || pg_temp.dtr_audit() || '|' || pg_temp.reviews(), '501,503|601,603,610,612,613|601,603,610,612,613', 'a department_manager (admin tier) reads every audit row');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0012","role":"authenticated"}', true);
select is(pg_temp.so_audit() || '|' || pg_temp.dtr_audit() || '|' || pg_temp.reviews(), '||', 'an INACTIVE SA reads no audit rows');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0013","role":"authenticated"}', true);
select is(pg_temp.so_audit() || '|' || pg_temp.dtr_audit() || '|' || pg_temp.reviews(), '||', 'an INACTIVE admin reads no sound-off, DTR confirmation or cover-up review rows');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0011","role":"authenticated"}', true);
select is(pg_temp.so_audit() || '|' || pg_temp.dtr_audit() || '|' || pg_temp.reviews(), '||', 'an unassigned supervisor reads no audit rows');
reset role;

-- ---- DTR writes (triggers back on) -----------------------------------------------------------------------------------------
-- an SA of A
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0003","role":"authenticated"}', true);
select is(pg_temp.upd_dtr('26200000-0000-4000-8000-000000000603'), 0, 'an SA of A: UPDATE of a B DTR row touches 0 rows');
select is(pg_temp.del_dtr('26200000-0000-4000-8000-000000000603'), 0, 'an SA of A: DELETE of a B DTR row touches 0 rows');
select is(pg_temp.upd_dtr('26200000-0000-4000-8000-000000000601'), 1, 'an SA of A: UPDATE of an A DTR row works');
select is(pg_temp.st($$ insert into public.dtr_entries (guard_id, detachment_id, work_date, status) values ('26200000-0000-4000-8000-0000000b0029', '26200000-0000-4000-8000-0000000d0002', '2026-11-20', 'present') $$), '42501',
  'an SA of A: INSERT of a DTR row for detachment B is refused (42501)');
select is(pg_temp.st($$ insert into public.dtr_entries (guard_id, store_id, work_date, status) values ('26200000-0000-4000-8000-0000000b0029', '26200000-0000-4000-8000-0000000e0001', '2026-11-20', 'present') $$), '42501',
  'an SA of A: INSERT of a null-detachment row at a store outside their stores is refused');
select is(pg_temp.st($$ insert into public.dtr_entries (id, guard_id, detachment_id, work_date, status) values ('26200000-0000-4000-8000-000000000620', '26200000-0000-4000-8000-0000000b0029', '26200000-0000-4000-8000-0000000d0001', '2026-11-20', 'present') $$), 'ok',
  'an SA of A: INSERT of a DTR row at A works');
select is(pg_temp.upd_dtr('26200000-0000-4000-8000-000000000620'), 1, 'an SA of A: UPDATE of the row they filed at A works');
select is(pg_temp.st($$ insert into public.dtr_entries (guard_id, detachment_id, work_date, status) values ('26200000-0000-4000-8000-0000000b0022', '26200000-0000-4000-8000-0000000d0001', '2026-11-12', 'present') $$), '23505',
  'an SA of A: a plain INSERT at A for a guard whose B row exists that date still returns the unique violation (23505)');
select is(pg_temp.del_dtr('26200000-0000-4000-8000-000000000620'), 1, 'an SA of A: DELETE of the A row works');
reset role;
select is((select detachment_id from public.dtr_entries where id = '26200000-0000-4000-8000-000000000603'), pg_temp.d(2), 'the B row is unchanged after the refused clash (still at B)');
-- a covering supervisor writes inside the window only; a stripped account writes nothing
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0014","role":"authenticated"}', true);
select is(pg_temp.upd_dtr('26200000-0000-4000-8000-000000000604'), 1, 'a covering supervisor: UPDATE of a B DTR row dated inside the window works');
select is(pg_temp.upd_dtr('26200000-0000-4000-8000-000000000605'), 0, 'a covering supervisor: UPDATE of a B DTR row dated before the window touches 0 rows');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0015","role":"authenticated"}', true);
select is(pg_temp.st($$ insert into public.dtr_entries (guard_id, detachment_id, work_date, status) values ('26200000-0000-4000-8000-0000000b0029', '26200000-0000-4000-8000-0000000d0002', '2026-11-11', 'present') $$), '42501',
  'a roles-stripped account with a live coverage row: INSERT at B is refused');
select is(pg_temp.upd_dtr('26200000-0000-4000-8000-000000000604'), 0, 'a roles-stripped account: UPDATE of a B row touches 0 rows');
select is(pg_temp.del_dtr('26200000-0000-4000-8000-000000000604'), 0, 'a roles-stripped account: DELETE of a B row touches 0 rows');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0011","role":"authenticated"}', true);
select is(pg_temp.st($$ insert into public.dtr_entries (guard_id, detachment_id, work_date, status) values ('26200000-0000-4000-8000-0000000b0029', '26200000-0000-4000-8000-0000000d0001', '2026-11-21', 'present') $$), '42501',
  'an unassigned supervisor: INSERT at A is refused');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0013","role":"authenticated"}', true);
select is(pg_temp.upd_dtr('26200000-0000-4000-8000-000000000601'), 0, 'an INACTIVE admin: UPDATE touches 0 rows');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0008","role":"authenticated"}', true);
select is(pg_temp.upd_dtr('26200000-0000-4000-8000-000000000603'), 1, 'an admin: UPDATE of any DTR row works');
select is(pg_temp.st($$ insert into public.dtr_entries (id, guard_id, detachment_id, work_date, status) values ('26200000-0000-4000-8000-000000000621', '26200000-0000-4000-8000-0000000b0029', '26200000-0000-4000-8000-0000000d0002', '2026-11-22', 'present') $$), 'ok',
  'an admin: INSERT at any detachment works');
select is(pg_temp.del_dtr('26200000-0000-4000-8000-000000000621'), 1, 'an admin: DELETE works');
reset role;

-- ---- roster_dtr_today (migration 20261201100400): today's status of the HOME detachment's guards, status only ---------------------------
-- g29 is homed at B and has a time record at A today (a borrowed guard): B's DC sees the status, A's DC asking for B sees nothing.
update public.employees set detachment_id = pg_temp.d(2) where id = pg_temp.e(29);
set local session_replication_role = replica;
insert into public.dtr_entries (id, guard_id, detachment_id, work_date, status) values
  ('26200000-0000-4000-8000-000000000630', pg_temp.e(29), pg_temp.d(1), (now() at time zone 'Asia/Manila')::date, 'present');
set local session_replication_role = origin;
create function pg_temp.rdt(p_dets uuid[]) returns text language sql stable as $$
  select coalesce(string_agg(right(guard_id::text, 2) || ':' || status, ',' order by guard_id), '') from public.roster_dtr_today(p_dets) where guard_id = '26200000-0000-4000-8000-0000000b0029' $$;
grant execute on function pg_temp.rdt(uuid[]) to public;
select is((select array_to_string(proargnames, ',') from pg_proc where oid = 'public.roster_dtr_today(uuid[])'::regprocedure), 'p_detachment_ids,guard_id,status',
  'roster_dtr_today returns exactly guard_id and status (no site, time or hours)');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0002","role":"authenticated"}', true);
select is(pg_temp.rdt(array[pg_temp.d(2)]), '29:present', 'DC of B: the borrowed home guard''s status, although the row is filed at A');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select is(pg_temp.rdt(array[pg_temp.d(2)]), '', 'DC of A passing {B}: nothing (the list is intersected with A''s scope)');
select is(pg_temp.rdt(array[pg_temp.d(1), pg_temp.d(2)]), '', 'DC of A passing {A,B}: still nothing for a B-homed guard');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0012","role":"authenticated"}', true);
select is(pg_temp.rdt(array[pg_temp.d(2)]), '', 'an INACTIVE SA of B: nothing');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0008","role":"authenticated"}', true);
select is(pg_temp.rdt(array[pg_temp.d(2)]), '29:present', 'admin: the list as given');
reset role;

-- ---- #2669 (migration 20270112100400): a no-post Day-Off carries the guard's HOME store, so the store arm of the read policies reaches it -------------------------
-- Written through the real triggers (they are ON again here): g31 is homed at store H; the Day-Off is filed with NO post, the trigger stamps H, and the DTR derive copies H onto the day_off cell.
-- Readers: SA 17 and supervisor 18 are assigned to H (allow); SA2 (store S) and the SA of A (detachment A only) are not (deny).
insert into auth.users (id, email, aud, role) select pg_temp.u(n), 'pgtap-sdr-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(17, 18) n;
update public.profiles set roles = array['sa'],         status = 'active' where id = pg_temp.u(17);
update public.profiles set roles = array['supervisor'], status = 'active' where id = pg_temp.u(18);
insert into public.stores (id, name, area, client_id, detachment_id) values ('26200000-0000-4000-8000-0000000e0002', 'pgTAP SDR home store H', 'NCR', null, null);
insert into public.employees (id, employee_type, status, user_id, linked_user_ids) values
  (pg_temp.e(32), 'sa', 'on_duty', pg_temp.u(17), '{}'::uuid[]), (pg_temp.e(33), 'supervisor', 'on_duty', pg_temp.u(18), '{}'::uuid[]);
insert into public.employees (id, employee_type, status, linked_user_ids, store_id) values (pg_temp.e(31), 'guard', 'on_duty', '{}'::uuid[], '26200000-0000-4000-8000-0000000e0002');
insert into public.sa_store_assignments (sa_id, store_id) values (pg_temp.e(32), '26200000-0000-4000-8000-0000000e0002'), (pg_temp.e(33), '26200000-0000-4000-8000-0000000e0002');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at)
  values ('26200000-0000-4000-8000-000000000701', pg_temp.e(31), pg_temp.u(16), null, null, 'day_off', '2026-06-26 09:00+08');
-- R1-B1: the same guard also files a Start with NO post (a guard's own INSERT policy does not require one): only a Day-Off takes the home store, so the Start and its present cell stay NULL-store
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at)
  values ('26200000-0000-4000-8000-000000000702', pg_temp.e(31), pg_temp.u(16), null, 'DS', 'start', '2026-06-27 09:00+08');
create function pg_temp.home_start_rows() returns text language sql stable as $$
  select (select count(*) from public.guard_soundoffs where guard_id = pg_temp.e(31) and type = 'start')::text || '|' || (select count(*) from public.dtr_entries where guard_id = pg_temp.e(31) and status = 'present')::text $$;
grant execute on function pg_temp.home_start_rows() to public;
create function pg_temp.home_rows() returns text language sql stable as $$
  select (select count(*) from public.guard_soundoffs where guard_id = pg_temp.e(31) and type = 'day_off')::text || '|' || (select count(*) from public.dtr_entries where guard_id = pg_temp.e(31) and status = 'day_off')::text $$;
grant execute on function pg_temp.home_rows() to public;
select is((select store_id from public.guard_soundoffs where id = '26200000-0000-4000-8000-000000000701'), '26200000-0000-4000-8000-0000000e0002'::uuid,
  'the no-post Day-Off was stamped with the guard''s home store H by the trigger');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0017","role":"authenticated"}', true);
select is(pg_temp.home_rows(), '1|1', 'allow: an SA assigned to the guard''s home store reads the no-post Day-Off AND its day_off DTR cell');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0018","role":"authenticated"}', true);
select is(pg_temp.home_rows(), '1|1', 'allow: a supervisor assigned to the guard''s home store reads the no-post Day-Off AND its day_off DTR cell');
select is(pg_temp.home_start_rows(), '0|0', 'deny (R1-B1): a reader assigned to the home store reads neither a no-post Start nor its present DTR cell (they keep a NULL store; only a Day-Off takes the home store)');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0006","role":"authenticated"}', true);
select is(pg_temp.home_rows(), '0|0', 'deny: an SA assigned to a DIFFERENT store (S) reads neither the no-post Day-Off nor its DTR cell');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0003","role":"authenticated"}', true);
select is(pg_temp.home_rows(), '0|0', 'deny: an SA of detachment A (no store assignment) reads neither the no-post Day-Off nor its DTR cell');
reset role;

-- #2763 (migration 20270117100700): a no-post Day-Off that REPLACES an unedited worked cell of another site takes the Day-Off's scope (no post, the guard's home store H), so H's readers see the cell and the old site's readers stop seeing it.
-- g34 is homed at H; its worked cell sits at detachment A with store S; the Day-Off is filed with no post the same day.
insert into public.employees (id, employee_type, status, linked_user_ids, store_id) values (pg_temp.e(34), 'guard', 'on_duty', '{}'::uuid[], '26200000-0000-4000-8000-0000000e0002');
insert into public.dtr_entries (guard_id, detachment_id, store_id, work_date, status, source) values (pg_temp.e(34), pg_temp.d(1), '26200000-0000-4000-8000-0000000e0001', '2026-06-28', 'present', 'soundoff');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at)
  values ('26200000-0000-4000-8000-000000000703', pg_temp.e(34), pg_temp.u(16), null, null, 'day_off', '2026-06-28 09:00+08');
create function pg_temp.replaced_rows() returns int language sql stable as $$ select count(*)::int from public.dtr_entries where guard_id = pg_temp.e(34) and status = 'day_off' $$;
grant execute on function pg_temp.replaced_rows() to public;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0017","role":"authenticated"}', true);
select is(pg_temp.replaced_rows(), 1, 'allow (#2763): an SA assigned to the guard''s home store reads the day_off cell that replaced a worked cell of another site');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0003","role":"authenticated"}', true);
select is(pg_temp.replaced_rows(), 0, 'deny (#2763): the SA of the old site (detachment A) no longer reads the replaced day_off cell');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0006","role":"authenticated"}', true);
select is(pg_temp.replaced_rows(), 0, 'deny (#2763): the SA assigned to the old cell''s store (S) does not read the replaced day_off cell either');
reset role;

-- #2763 R1-B2 (owner 2026-12-02): worked cells of A / store S that already have old-site history (g35: a confirmation audit row; g36: a cover-up review) KEEP their scope under the same no-post Day-Off, so the old site's
-- history is not handed to the home store H's readers (both side tables authorize through the parent cell's CURRENT scope).
insert into public.employees (id, employee_type, status, linked_user_ids, store_id) select pg_temp.e(n), 'guard', 'on_duty', '{}'::uuid[], '26200000-0000-4000-8000-0000000e0002' from generate_series(35, 36) n;
insert into public.dtr_entries (guard_id, detachment_id, store_id, work_date, status, source) values
  (pg_temp.e(35), pg_temp.d(1), '26200000-0000-4000-8000-0000000e0001', '2026-06-29', 'present', 'soundoff'), (pg_temp.e(36), pg_temp.d(1), '26200000-0000-4000-8000-0000000e0001', '2026-06-30', 'present', 'soundoff');
insert into public.dtr_confirmation_audit (dtr_entry_id, detachment_id, recorded_detachment_id, work_date, action) select id, detachment_id, detachment_id, work_date, 'confirmed' from public.dtr_entries where guard_id = pg_temp.e(35);
insert into public.sa_coverup_reviews (dtr_entry_id, recorded_detachment_id) select id, detachment_id from public.dtr_entries where guard_id = pg_temp.e(36);
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  ('26200000-0000-4000-8000-000000000704', pg_temp.e(35), pg_temp.u(16), null, null, 'day_off', '2026-06-29 09:00+08'),
  ('26200000-0000-4000-8000-000000000705', pg_temp.e(36), pg_temp.u(16), null, null, 'day_off', '2026-06-30 09:00+08');
-- day_off cells | confirmation audit rows | cover-up reviews the caller reads for g35 / g36
create function pg_temp.kept_rows() returns text language sql stable as $$
  select (select count(*) from public.dtr_entries where guard_id in (pg_temp.e(35), pg_temp.e(36)) and status = 'day_off') || '|'
      || (select count(*) from public.dtr_confirmation_audit where dtr_entry_id in (select id from public.dtr_entries where guard_id = pg_temp.e(35))) || '|'
      || (select count(*) from public.sa_coverup_reviews where dtr_entry_id in (select id from public.dtr_entries where guard_id = pg_temp.e(36))) $$;
grant execute on function pg_temp.kept_rows() to public;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0003","role":"authenticated"}', true);
select is(pg_temp.kept_rows(), '2|1|1', 'allow (#2763 R1-B2): the SA of the old site (detachment A) still reads both day_off cells that carry old-site history, plus the audit row and the review');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0017","role":"authenticated"}', true);
select is(pg_temp.kept_rows(), '0|0|0', 'deny (#2763 R1-B2): the SA assigned to the guards'' home store H reads neither those cells nor the old site''s audit row / cover-up review');
reset role;

-- ---- #2968 P2-D: history scope across a move, the stamps, merge, the helper ------------------------------------------------------
-- history_head_sa_sees_moved: the head SA (scope A and B) keeps reading the A-stamped history of cells that moved A -> B. Fails under a "recorded site = the cell's current site" rule.
-- history_own_row_kept: an SA whose scope is neither A nor B (SA2, store S only) keeps the history of their OWN moved row (613). Fails under the same rule (own-row arm missing).
-- (the deny side: a DC of B reads neither 612 nor 613 above: '603,610'.)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0005","role":"authenticated"}', true);
select is(pg_temp.dtr_audit(), '601,603,610,612,613', 'history_head_sa_sees_moved: the head SA reads the A-stamped confirmations of the cells that moved to B');
select is(pg_temp.reviews(), '601,603,610,612,613', 'history_head_sa_sees_moved: the head SA reads the A-stamped reviews of the cells that moved to B');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0006","role":"authenticated"}', true);
select is(pg_temp.dtr_audit(), '613', 'history_own_row_kept: the SA of store S only reads the confirmation of their own moved row');
select is(pg_temp.reviews(), '613', 'history_own_row_kept: the SA of store S only reads the review of their own moved row');
reset role;

-- review_stamp_forced: a payload stamp is ignored on INSERT and an UPDATE after the cell moved keeps the site the review was written at (fails before 1a: the column does not exist).
insert into public.sa_coverup_reviews (dtr_entry_id, recorded_detachment_id) values ('26200000-0000-4000-8000-000000000602', pg_temp.d(2));
select is((select recorded_detachment_id from public.sa_coverup_reviews where dtr_entry_id = '26200000-0000-4000-8000-000000000602'), pg_temp.d(1),
  'review_stamp_forced: a forged stamp on INSERT is replaced by the cell''s site (A)');
update public.dtr_entries set detachment_id = pg_temp.d(2) where id = '26200000-0000-4000-8000-000000000602';
update public.sa_coverup_reviews set notes = 'edited after the move', recorded_detachment_id = pg_temp.d(2) where dtr_entry_id = '26200000-0000-4000-8000-000000000602';
select is((select recorded_detachment_id from public.sa_coverup_reviews where dtr_entry_id = '26200000-0000-4000-8000-000000000602'), pg_temp.d(1),
  'review_stamp_forced: an UPDATE after the cell moved (and a forged stamp) leaves the review at A');

-- merge_repoints_stamps: a merged-away site's history stamps move to the surviving site (fails before the merge restatement: the rows stay on a deleted site, 0 rows for B's DC).
set local session_replication_role = replica;
insert into public.detachments (id, name, area, city, client_id, start_date) values (pg_temp.d(3), 'pgTAP SDR C (merged away)', 'NCR', 'Pgtap City', '26200000-0000-4000-8000-0000000c0001', '2025-01-01');
insert into public.dtr_entries (id, guard_id, detachment_id, store_id, work_date, status) values ('26200000-0000-4000-8000-000000000614', pg_temp.e(29), pg_temp.d(3), null, '2026-11-15', 'present');
insert into public.dtr_confirmation_audit (dtr_entry_id, detachment_id, recorded_detachment_id, work_date, action) values ('26200000-0000-4000-8000-000000000614', pg_temp.d(3), pg_temp.d(3), '2026-11-15', 'confirmed');
insert into public.sa_coverup_reviews (dtr_entry_id, recorded_detachment_id) values ('26200000-0000-4000-8000-000000000614', pg_temp.d(3));
-- #305: a review whose cell was removed (dtr_entry_id NULL) at the merged site must not break the merge (its merge-record key and lock order cannot be the cell id)
insert into public.dtr_entries (id, guard_id, detachment_id, store_id, work_date, status) values ('26200000-0000-4000-8000-000000000660', pg_temp.e(30), pg_temp.d(3), null, '2026-11-16', 'present');
insert into public.sa_coverup_reviews (dtr_entry_id, recorded_detachment_id) values ('26200000-0000-4000-8000-000000000660', pg_temp.d(3));
set local session_replication_role = origin;
delete from public.dtr_entries where id = '26200000-0000-4000-8000-000000000660';
select public.merge_detachment(pg_temp.d(3), pg_temp.d(2));
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0002","role":"authenticated"}', true);
select is(pg_temp.dtr_audit(), '603,610,614', 'merge_repoints_stamps: the DC of the surviving site reads the merged site''s confirmation');
select is(pg_temp.reviews(), '603,610,614', 'merge_repoints_stamps: the DC of the surviving site reads the merged site''s review');
reset role;
select is((select count(*)::int from public.dtr_confirmation_audit where detachment_id = pg_temp.d(3) or recorded_detachment_id = pg_temp.d(3)) + (select count(*)::int from public.sa_coverup_reviews where recorded_detachment_id = pg_temp.d(3)), 0,
  'merge_repoints_stamps: no history stamp is left on the deleted site');
-- R13-B1: the re-point overwrites the site each event was recorded at; the merge record keeps the pre-image (fails without it: 0 rows, and an event confirmed at the merged site reads like one confirmed at the kept site).
select is((select count(*)::int from public.detachment_merge_rows where table_name = 'dtr_confirmation_audit' and action = 'before_update'
    and row ->> 'detachment_id' = pg_temp.d(3)::text and row ->> 'recorded_detachment_id' = pg_temp.d(3)::text), 1,
  'merge_repoints_stamps: the merge record keeps the confirmation as it was recorded at the merged site');
select is((select count(*)::int from public.detachment_merge_rows where table_name = 'sa_coverup_reviews' and action = 'before_update'
    and row_id = '26200000-0000-4000-8000-000000000614' and row ->> 'recorded_detachment_id' = pg_temp.d(3)::text), 1,
  'merge_repoints_stamps: the merge record keeps the review as it was recorded at the merged site');

-- history_no_post_cross_store (#2968 R1-B4): a no-post cell's history (NULL stamp) must not read as "the same site" as the cell's NULL site. Failure it catches: a cell recorded at store T (no detachment)
-- whose store later changes to S (SA2's store, the parent policy admits SA2 through the store) handed T's confirmation and review to SA2, because both history policies compared NULL with NULL as equal.
-- Deny: SA2 (user 6) reads neither row; allow: the admin still reads both (and SA2 still reads the parent cell, so the deny is the history arm, not the parent).
set local session_replication_role = replica;
insert into public.stores (id, name, area, client_id, detachment_id) values ('26200000-0000-4000-8000-0000000e0009', 'pgTAP SDR store T', 'NCR', null, null);
insert into public.employees (id, employee_type, status, linked_user_ids) values (pg_temp.e(41), 'guard', 'on_duty', '{}'::uuid[]);
insert into public.dtr_entries (id, guard_id, detachment_id, store_id, work_date, status) values ('26200000-0000-4000-8000-000000000615', pg_temp.e(41), null, '26200000-0000-4000-8000-0000000e0009', '2026-11-16', 'present');
insert into public.dtr_confirmation_audit (dtr_entry_id, detachment_id, recorded_detachment_id, work_date, action) values ('26200000-0000-4000-8000-000000000615', null, null, '2026-11-16', 'confirmed');
insert into public.sa_coverup_reviews (dtr_entry_id, recorded_detachment_id) values ('26200000-0000-4000-8000-000000000615', null);
update public.dtr_entries set store_id = '26200000-0000-4000-8000-0000000e0001' where id = '26200000-0000-4000-8000-000000000615';
set local session_replication_role = origin;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0006","role":"authenticated"}', true);
select is((select count(*)::int from public.dtr_entries where id = '26200000-0000-4000-8000-000000000615'), 1, 'history_no_post_cross_store: SA2 reads the no-post cell itself (it now sits at their store)');
select is(position('615' in pg_temp.dtr_audit() || pg_temp.reviews()), 0, 'history_no_post_cross_store: SA2 reads neither the confirmation nor the review recorded at the other store');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0008","role":"authenticated"}', true);
select ok(position('615' in pg_temp.dtr_audit()) > 0 and position('615' in pg_temp.reviews()) > 0, 'history_no_post_cross_store: the admin still reads both rows');
reset role;
select is((select recorded_detachment_id from public.sa_coverup_reviews where dtr_entry_id = '26200000-0000-4000-8000-000000000615') is null, true, 'history_no_post_cross_store: the review keeps its NULL stamp (nothing re-stamps it to a site)');

-- ---- #204 (20270305100000): history that outlives a rebuilt or removed cell keeps the site it was recorded at ----------------------------------
-- e(50): a cell at A, confirmed (the real trigger stamps A), then the cell is removed and re-created at B (a rebuild at another site): the history is re-linked to the new cell and still says A.
-- e(51): a cell at A, confirmed, then removed for good: the history has no cell any more.
insert into public.employees (id, employee_type, status, linked_user_ids, store_id) select pg_temp.e(n), 'guard', 'on_duty', '{}'::uuid[], '26200000-0000-4000-8000-0000000e0002' from generate_series(50, 51) n;
insert into public.dtr_entries (id, guard_id, detachment_id, store_id, work_date, status, source) values
  ('26200000-0000-4000-8000-000000000616', pg_temp.e(50), pg_temp.d(1), null, '2026-11-17', 'present', 'soundoff'),
  ('26200000-0000-4000-8000-000000000618', pg_temp.e(51), pg_temp.d(1), null, '2026-11-17', 'present', 'soundoff');
update public.dtr_entries set confirmed_by = pg_temp.u(8), confirmed_at = now() where id in ('26200000-0000-4000-8000-000000000616', '26200000-0000-4000-8000-000000000618');
delete from public.dtr_entries where id in ('26200000-0000-4000-8000-000000000616', '26200000-0000-4000-8000-000000000618');
insert into public.dtr_entries (id, guard_id, detachment_id, store_id, work_date, status, source) values
  ('26200000-0000-4000-8000-000000000617', pg_temp.e(50), pg_temp.d(2), null, '2026-11-17', 'present', 'soundoff');
create function pg_temp.hist(p_guard uuid) returns text language sql stable as $$
  select coalesce(string_agg(action || ':' || coalesce(right(dtr_entry_id::text, 3), '-') || ':' || (recorded_detachment_id = '26200000-0000-4000-8000-0000000d0001')::text, ',' order by action), '')
    from public.dtr_confirmation_audit where guard_id = p_guard $$;
grant execute on function pg_temp.hist(uuid) to public;
select is(pg_temp.hist(pg_temp.e(50)), 'confirmed:617:true,unconfirmed:617:true', 'fixture (#204): the history of the rebuilt cell is linked to the new cell and still recorded at A');
select is(pg_temp.hist(pg_temp.e(51)), 'confirmed:-:true,unconfirmed:-:true', 'fixture (#204): the history of the removed cell has no cell and is recorded at A');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0005","role":"authenticated"}', true);
-- FAILS IF a re-linked row stops being readable by staff of the site it was recorded at (the head SA of both sites)
select ok(position('617' in pg_temp.dtr_audit()) > 0, 'history_relinked_allow (#204): the head SA, whose scope holds the recorded site A, reads the history re-linked to the cell that now sits at B');
select is((select count(*)::int from public.dtr_confirmation_audit where guard_id = pg_temp.e(51)), 0, 'history_orphan_deny (#204): a head SA reads no history of a cell that is gone (no parent to read through)');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0002","role":"authenticated"}', true);
-- FAILS IF the site a rebuilt cell moved to inherits the old site's history (#2968): re-linking must not re-stamp the row
select is(position('617' in pg_temp.dtr_audit()), 0, 'history_relinked_deny (#204): the DC of B, whose site now holds the rebuilt cell, does NOT read the history recorded at A');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0008","role":"authenticated"}', true);
select is((select count(*)::int from public.dtr_confirmation_audit where guard_id = pg_temp.e(51)), 2, 'history_orphan_allow (#204): the admin tier reads the history of a cell that is gone');
reset role;

-- R1-B1: the own-row arm follows the HISTORY row's guard, not the parent cell's current guard. e(6) (the SA2 account, scope: store S only) has a cell at A, confirmed (history: guard e(6), recorded at A).
-- The cell is then moved to B (still e(6)'s: only the own-row arm can grant, the same-site arm no longer matches), then re-pointed to e(11) (the unassigned supervisor, no scope: sees only their own cell).
insert into public.dtr_entries (id, guard_id, detachment_id, store_id, work_date, status, source) values ('26200000-0000-4000-8000-000000000619', pg_temp.e(6), pg_temp.d(1), null, '2026-11-18', 'present', 'soundoff');
update public.dtr_entries set confirmed_by = pg_temp.u(8), confirmed_at = now() where id = '26200000-0000-4000-8000-000000000619';
update public.dtr_entries set detachment_id = pg_temp.d(2) where id = '26200000-0000-4000-8000-000000000619';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0006","role":"authenticated"}', true);
select is(position('619' in pg_temp.dtr_audit()) > 0, true, 'history_own_allow (#204 R1-B1): the guard the history is about reads it through their own cell even after the cell moved to another site');
reset role;
update public.dtr_entries set guard_id = pg_temp.e(11) where id = '26200000-0000-4000-8000-000000000619';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0011","role":"authenticated"}', true);
select is(pg_temp.dtr_cells(), '619', 'fixture (#204 R1-B1): the guard the cell was re-pointed to sees the cell (so a deny below is not a hidden parent)');
-- FAILS IF a cell re-pointed to another guard hands the first guard's confirmation history to the new one (the own-row arm read the parent cell's current guard)
select is(position('619' in pg_temp.dtr_audit()), 0, 'history_own_deny_repointed (#204 R1-B1): the guard the cell was re-pointed to does NOT read the history of the first guard');
reset role;

-- R2-B1: the same-site arm must not grant it either. e(6) has a cell at A (id ...640), confirmed (history: guard e(6), recorded at A). The cell STAYS at A and is re-pointed to e(11) (no scope: reads only their own cell).
insert into public.dtr_entries (id, guard_id, detachment_id, store_id, work_date, status, source) values ('26200000-0000-4000-8000-000000000640', pg_temp.e(6), pg_temp.d(1), null, '2026-11-19', 'present', 'soundoff');
update public.dtr_entries set confirmed_by = pg_temp.u(8), confirmed_at = now() where id = '26200000-0000-4000-8000-000000000640';
update public.dtr_entries set guard_id = pg_temp.e(11) where id = '26200000-0000-4000-8000-000000000640';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0011","role":"authenticated"}', true);
select is((select count(*)::int from public.dtr_entries where id = '26200000-0000-4000-8000-000000000640'), 1, 'fixture (#204 R2-B1): the guard the cell was re-pointed to (cell still at the recorded site) sees the cell');
-- FAILS IF the same-site arm grants on the parent cell's site alone: a cell re-pointed to another guard at the SAME site would hand the first guard's history to the new guard
select is((select count(*)::int from public.dtr_confirmation_audit where dtr_entry_id = '26200000-0000-4000-8000-000000000640'), 0, 'history_same_site_deny_repointed (#204 R2-B1): the guard a same-site cell was re-pointed to does NOT read the history of the first guard');
reset role;

-- ---- #305 (20270307100000): a cover-up review that outlives its cell is read through its OWN guard, never the cell's current one ----------------------------------
-- FAILS IF a merge with a cell-less review at the merged site breaks, leaves the review on the deleted site, or journals it under a NULL key
select is((select count(*)::int from public.detachment_merge_rows where table_name = 'sa_coverup_reviews' and action = 'before_update' and row_id is not null and row ->> 'dtr_entry_id' is null and row ->> 'recorded_detachment_id' = pg_temp.d(3)::text), 1,
  'merge_orphan_review (#305): the merge completed and its record keeps the cell-less review under a non-null key');
select is((select recorded_detachment_id from public.sa_coverup_reviews where guard_id = pg_temp.e(30) and dtr_entry_id is null), pg_temp.d(2), 'merge_orphan_review (#305): the cell-less review moved to the surviving site');
-- e(6) (SA2 account): a cell at A rebuilt at B; the review is re-attached to the new cell and still says A
insert into public.dtr_entries (id, guard_id, detachment_id, store_id, work_date, status, source) values ('26200000-0000-4000-8000-000000000650', pg_temp.e(6), pg_temp.d(1), null, '2026-11-20', 'present', 'soundoff');
insert into public.sa_coverup_reviews (dtr_entry_id) values ('26200000-0000-4000-8000-000000000650');
delete from public.dtr_entries where id = '26200000-0000-4000-8000-000000000650';
insert into public.dtr_entries (id, guard_id, detachment_id, store_id, work_date, status, source) values ('26200000-0000-4000-8000-000000000651', pg_temp.e(6), pg_temp.d(2), null, '2026-11-20', 'present', 'soundoff');
select is((select dtr_entry_id::text from public.sa_coverup_reviews where guard_id = pg_temp.e(6) and work_date = '2026-11-20'), '26200000-0000-4000-8000-000000000651', 'fixture (#305): the review is attached to the rebuilt cell');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0006","role":"authenticated"}', true);
select is((select count(*)::int from public.sa_coverup_reviews where guard_id = pg_temp.e(6) and work_date = '2026-11-20'), 1, 'review_own_allow (#305): the guard the review is about reads it through the rebuilt cell');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0002","role":"authenticated"}', true);
-- FAILS IF the site a rebuilt cell moved to inherits the old site's review (the re-link must not re-stamp it)
select is((select count(*)::int from public.sa_coverup_reviews where guard_id = pg_temp.e(6) and work_date = '2026-11-20'), 0, 'review_relinked_deny (#305): the DC of B, whose site now holds the rebuilt cell, does NOT read the review recorded at A');
reset role;
-- same-site arm: a cell at A re-pointed to e(11) (no scope: reads only their own cell) stays at A
insert into public.dtr_entries (id, guard_id, detachment_id, store_id, work_date, status, source) values ('26200000-0000-4000-8000-000000000652', pg_temp.e(6), pg_temp.d(1), null, '2026-11-21', 'present', 'soundoff');
insert into public.sa_coverup_reviews (dtr_entry_id) values ('26200000-0000-4000-8000-000000000652');
update public.dtr_entries set guard_id = pg_temp.e(11) where id = '26200000-0000-4000-8000-000000000652';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0011","role":"authenticated"}', true);
select is((select count(*)::int from public.dtr_entries where id = '26200000-0000-4000-8000-000000000652'), 1, 'fixture (#305): the guard the cell was re-pointed to sees the cell (so the deny below is not a hidden parent)');
-- FAILS IF the same-site arm grants on the parent cell's site alone: a re-pointed cell would hand the first guard's review to the new guard
select is((select count(*)::int from public.sa_coverup_reviews where guard_id = pg_temp.e(6) and work_date = '2026-11-21'), 0, 'review_same_site_deny_repointed (#305): the guard a same-site cell was re-pointed to does NOT read the first guard''s review');
reset role;
-- a review with no cell: the admin tier reads it, the head SA of its site does not (no parent to read through: fails closed)
insert into public.dtr_entries (id, guard_id, detachment_id, store_id, work_date, status, source) values ('26200000-0000-4000-8000-000000000653', pg_temp.e(6), pg_temp.d(1), null, '2026-11-22', 'present', 'soundoff');
insert into public.sa_coverup_reviews (dtr_entry_id) values ('26200000-0000-4000-8000-000000000653');
delete from public.dtr_entries where id = '26200000-0000-4000-8000-000000000653';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0008","role":"authenticated"}', true);
select is((select count(*)::int from public.sa_coverup_reviews where guard_id = pg_temp.e(6) and work_date = '2026-11-22' and dtr_entry_id is null), 1, 'review_orphan_allow (#305): the admin tier reads a review whose cell is gone');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0005","role":"authenticated"}', true);
select is((select count(*)::int from public.sa_coverup_reviews where guard_id = pg_temp.e(6) and work_date = '2026-11-22'), 0, 'review_orphan_deny (#305): a head SA, whose scope holds the review''s site, reads no review of a cell that is gone');
reset role;
-- coverage window: the review's OWN work date decides, not its cell's. The DC of A (standing access to A) also covers B 11-10..11-12. e(61): reviewed at B on 11-09, the cell is removed, rebuilt at A, then moved
-- into the window with triggers off (the review stays attached, its date no longer the cell's). e(62): reviewed at B inside the window and rebuilt at A.
insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until) values (pg_temp.d(2), pg_temp.e(1), '2026-11-10', '2026-11-12');
insert into public.employees (id, employee_type, status, linked_user_ids) select pg_temp.e(n), 'guard', 'on_duty', '{}'::uuid[] from generate_series(61, 62) n;
insert into public.dtr_entries (id, guard_id, detachment_id, store_id, work_date, status, source) values
  ('26200000-0000-4000-8000-000000000661', pg_temp.e(61), pg_temp.d(2), null, '2026-11-09', 'present', 'soundoff'),
  ('26200000-0000-4000-8000-000000000662', pg_temp.e(62), pg_temp.d(2), null, '2026-11-10', 'present', 'soundoff');
insert into public.sa_coverup_reviews (dtr_entry_id) values ('26200000-0000-4000-8000-000000000661'), ('26200000-0000-4000-8000-000000000662');
delete from public.dtr_entries where id in ('26200000-0000-4000-8000-000000000661', '26200000-0000-4000-8000-000000000662');
insert into public.dtr_entries (id, guard_id, detachment_id, store_id, work_date, status, source) values
  ('26200000-0000-4000-8000-000000000663', pg_temp.e(61), pg_temp.d(1), null, '2026-11-09', 'present', 'soundoff'),
  ('26200000-0000-4000-8000-000000000664', pg_temp.e(62), pg_temp.d(1), null, '2026-11-10', 'present', 'soundoff');
set local session_replication_role = replica;
update public.dtr_entries set work_date = '2026-11-10' where id = '26200000-0000-4000-8000-000000000663';
set local session_replication_role = origin;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select is((select count(*)::int from public.dtr_entries where id = '26200000-0000-4000-8000-000000000663'), 1, 'fixture (#305): the DC of A sees the cell that moved into the window (so the deny below is not a hidden parent)');
select is((select count(*)::int from public.sa_coverup_reviews where guard_id = pg_temp.e(62)), 1, 'review_coverage_allow (#305): covering B, they read a re-attached review of B dated inside the window');
-- FAILS IF the coverage arm tests the parent cell's date: a review dated before the window becomes readable once its cell's date is inside it
select is((select count(*)::int from public.sa_coverup_reviews where guard_id = pg_temp.e(61)), 0, 'review_coverage_deny (#305): covering B, they do NOT read a review of B dated before the window although its cell now sits inside it');
reset role;

-- a cell re-pointed in place (guard, then date): its review keeps its own guard-day. e(65)'s reviewed cell moves to e(66); then e(65) gets a new cell that day. e(66) already has a review with no cell on 11-24.
insert into public.employees (id, employee_type, status, linked_user_ids) select pg_temp.e(n), 'guard', 'on_duty', '{}'::uuid[] from generate_series(65, 66) n;
insert into public.dtr_entries (id, guard_id, detachment_id, store_id, work_date, status, source) values
  ('26200000-0000-4000-8000-000000000665', pg_temp.e(65), pg_temp.d(1), null, '2026-11-23', 'present', 'soundoff'),
  ('26200000-0000-4000-8000-000000000666', pg_temp.e(66), pg_temp.d(1), null, '2026-11-24', 'present', 'soundoff');
insert into public.sa_coverup_reviews (dtr_entry_id) values ('26200000-0000-4000-8000-000000000665'), ('26200000-0000-4000-8000-000000000666');
delete from public.dtr_entries where id = '26200000-0000-4000-8000-000000000666';
update public.dtr_entries set guard_id = pg_temp.e(66) where id = '26200000-0000-4000-8000-000000000665';
insert into public.dtr_entries (id, guard_id, detachment_id, store_id, work_date, status, source) values
  ('26200000-0000-4000-8000-000000000667', pg_temp.e(65), pg_temp.d(1), null, '2026-11-23', 'present', 'soundoff');
-- FAILS IF the moved cell keeps the first guard's review: saving a review on the original guard-day's new cell hits the one-review-per-guard-day key (23505), which ON CONFLICT (dtr_entry_id) cannot resolve
select is(pg_temp.st($$ insert into public.sa_coverup_reviews (dtr_entry_id) values ('26200000-0000-4000-8000-000000000667') on conflict (dtr_entry_id) do update set notes = 'saved again' $$), 'ok',
  'review_moved_cell (#305): a review can be saved for the original guard-day after its cell was re-pointed to another guard');
update public.dtr_entries set work_date = '2026-11-24' where id = '26200000-0000-4000-8000-000000000665';
-- FAILS IF a moved cell does not take over the review waiting on its new guard-day
select is((select string_agg((guard_id = pg_temp.e(66))::text || ':' || work_date::text, ',') from public.sa_coverup_reviews where dtr_entry_id = '26200000-0000-4000-8000-000000000665'), 'true:2026-11-24',
  'review_moved_cell (#305): a cell moved to another date takes the review of its new guard-day');

-- the fill trigger locks the cell it reads. The probe sorts between it and the validation trigger (which takes the same lock only afterwards), so it sees what the fill trigger itself holds.
create extension if not exists pgrowlocks with schema extensions;
insert into public.employees (id, employee_type, status, linked_user_ids) values (pg_temp.e(67), 'guard', 'on_duty', '{}'::uuid[]);
insert into public.dtr_entries (id, guard_id, detachment_id, store_id, work_date, status, source) values
  ('26200000-0000-4000-8000-000000000668', pg_temp.e(67), pg_temp.d(1), null, '2026-11-25', 'present', 'soundoff');
create temp table fill_locks (modes text);
create function pg_temp.probe_fill_lock() returns trigger language plpgsql as $$
begin
  insert into fill_locks
    select coalesce(string_agg(m.mode, ','), 'none') from public.dtr_entries d
      left join lateral (select unnest(l.modes) as mode from extensions.pgrowlocks('public.dtr_entries') l where l.locked_row = d.ctid) m on true
     where d.id = new.dtr_entry_id;
  return new;
end $$;
create trigger sa_coverup_reviews_fill_probe before insert on public.sa_coverup_reviews for each row execute function pg_temp.probe_fill_lock();
insert into public.sa_coverup_reviews (dtr_entry_id) values ('26200000-0000-4000-8000-000000000668');
drop trigger sa_coverup_reviews_fill_probe on public.sa_coverup_reviews;
-- FAILS IF the fill trigger reads the cell unlocked: a guard or date change committing before the validation trigger's lock leaves the review stamped with the old guard-day
select ok((select position('For Share' in modes) > 0 from fill_locks), 'review_fill_locks_cell (#305): the guard-day of a new review is read under FOR SHARE on its cell');

-- (#368) the confirmation history follows the same rule. e(68) confirmed at B on 11-09, e(69) at B on 11-10; both cells then sit at A on 11-10. e(70) confirmed at B on 11-09; only the date of its cell moves, to 11-10
-- (triggers off: each history row keeps its own site and date).
insert into public.employees (id, employee_type, status, linked_user_ids) select pg_temp.e(n), 'guard', 'on_duty', '{}'::uuid[] from generate_series(68, 70) n;
insert into public.dtr_entries (id, guard_id, detachment_id, store_id, work_date, status, source) values
  ('26200000-0000-4000-8000-000000000669', pg_temp.e(68), pg_temp.d(2), null, '2026-11-09', 'present', 'soundoff'),
  ('26200000-0000-4000-8000-000000000670', pg_temp.e(69), pg_temp.d(2), null, '2026-11-10', 'present', 'soundoff'),
  ('26200000-0000-4000-8000-000000000671', pg_temp.e(70), pg_temp.d(2), null, '2026-11-09', 'present', 'soundoff');
update public.dtr_entries set confirmed_by = pg_temp.u(8), confirmed_at = now() where id in ('26200000-0000-4000-8000-000000000669', '26200000-0000-4000-8000-000000000670', '26200000-0000-4000-8000-000000000671');
set local session_replication_role = replica;
update public.dtr_entries set detachment_id = pg_temp.d(1), work_date = '2026-11-10' where id in ('26200000-0000-4000-8000-000000000669', '26200000-0000-4000-8000-000000000670');
update public.dtr_entries set work_date = '2026-11-10' where id = '26200000-0000-4000-8000-000000000671';
set local session_replication_role = origin;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select is((select count(*)::int from public.dtr_confirmation_audit where guard_id = pg_temp.e(69)), 1, 'history_coverage_allow (#368): covering B, the DC of A reads confirmation history of B dated inside the window');
-- FAILS IF the coverage arm tests the parent cell's date: history dated before the window becomes readable once its cell's date is inside it
select is((select count(*)::int from public.dtr_confirmation_audit where guard_id = pg_temp.e(68)), 0, 'history_coverage_deny (#368): covering B, they do NOT read history of B dated before the window although its cell now sits inside it');
-- FAILS IF the same-site arm ignores the date: the cell stays at B with the same guard, so that arm admits history dated before the window
select is((select count(*)::int from public.dtr_entries where id = '26200000-0000-4000-8000-000000000671')::text || '|' || (select count(*)::int from public.dtr_confirmation_audit where guard_id = pg_temp.e(70))::text, '1|0',
  'history_same_site_deny_redated (#368): covering B, they see a cell of B whose date moved into the window but NOT its history dated before the window');
reset role;

select * from finish();
rollback;
