-- RLS proof for the row scope on public.guard_uirs (migration 20261201100200_guard_uirs_row_scope.sql) and the two grammar helpers that mirror it
-- (ai_grammar_viewer_reads_all('uir'), ai_grammar_actor_can_update_uir), executed as the REAL session roles. Everything rolls back; synthetic fixtures.
-- Plan: docs/plans/2026-11-14-sa-supervisor-rls-scope.md, Task 3. Same predicate P as 20261201100100 (admin tier / detachment in scope / store arm
-- only when detachment_id is null / coverage window), UPDATE without the coverage arm; own arms unchanged.
--
-- Fixtures (detachments A, B of head client HC; store S has no detachment, no client; users as in rls_soundoffs_dtr_row_scope.test.sql):
--   UIR 701 A 11-11 · 702 B 11-11 · 703 B 11-12 23:30 · 704 B 11-13 00:30 · 705 null det, store S · 706 null det null store
--   707 host detachment B with HOME store S (SA2 must NOT see it) · 708 B 11-11 filed by the guard user (own row)
begin;
create extension if not exists pgtap with schema extensions;
select plan(63);

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('26200000-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.e(n int) returns uuid language sql immutable as $$ select ('26200000-0000-4000-8000-0000000b' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.d(n int) returns uuid language sql immutable as $$ select ('26200000-0000-4000-8000-0000000d' || lpad(n::text, 4, '0'))::uuid $$;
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

create function pg_temp.uirs() returns text language sql stable as $$
  select coalesce(string_agg(right(id::text, 3), ',' order by id), '') from public.guard_uirs where id::text like '26200000-0000-4000-8000-0000000%' $$;
create function pg_temp.st(p_sql text) returns text language plpgsql as $$ begin execute p_sql; return 'ok'; exception when others then return sqlstate; end $$;
create function pg_temp.upd_uir(p_id text) returns int language plpgsql as $$ declare n int; begin update public.guard_uirs set what_text = what_text where id = p_id::uuid; get diagnostics n = row_count; return n; end $$;
grant execute on function pg_temp.u(int), pg_temp.e(int), pg_temp.d(int), pg_temp.uirs(), pg_temp.st(text), pg_temp.upd_uir(text) to public;

insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, store_id, incident_date, review_status, what_text) values
  ('26200000-0000-4000-8000-000000000701', pg_temp.e(21), pg_temp.u(16), pg_temp.d(1), null, '2026-11-11 09:00+08', 'pending', 'uir a'),
  ('26200000-0000-4000-8000-000000000702', pg_temp.e(22), pg_temp.u(16), pg_temp.d(2), null, '2026-11-11 09:00+08', 'pending', 'uir b'),
  ('26200000-0000-4000-8000-000000000703', pg_temp.e(26), pg_temp.u(16), pg_temp.d(2), null, '2026-11-12 23:30+08', 'pending', 'uir b last day'),
  ('26200000-0000-4000-8000-000000000704', pg_temp.e(26), pg_temp.u(16), pg_temp.d(2), null, '2026-11-13 00:30+08', 'pending', 'uir b day after'),
  ('26200000-0000-4000-8000-000000000705', pg_temp.e(23), pg_temp.u(16), null, '26200000-0000-4000-8000-0000000e0001', '2026-11-11 09:00+08', 'pending', 'uir store s'),
  ('26200000-0000-4000-8000-000000000706', pg_temp.e(24), pg_temp.u(16), null, null, '2026-11-11 09:00+08', 'pending', 'uir nowhere'),
  ('26200000-0000-4000-8000-000000000707', pg_temp.e(23), pg_temp.u(16), pg_temp.d(2), '26200000-0000-4000-8000-0000000e0001', '2026-11-11 09:00+08', 'pending', 'uir host b home s'),
  ('26200000-0000-4000-8000-000000000708', pg_temp.e(30), pg_temp.u(7),  pg_temp.d(2), null, '2026-11-11 09:00+08', 'pending', 'uir own'),
  -- migration 20261219100300 (12 h night tail of the coverage arm): the boundary UIRs at B. 709 = 11-13 11:59 (minus 12 h = 11-12 23:59, inside the window), 710 = 11-13 12:00
  -- (minus 12 h = 11-13 00:00, outside), 711 = 11-09 20:00 (BEFORE the window start: the tail only extends the END).
  ('26200000-0000-4000-8000-000000000709', pg_temp.e(26), pg_temp.u(16), pg_temp.d(2), null, '2026-11-13 11:59+08', 'pending', 'uir b tail edge in'),
  ('26200000-0000-4000-8000-000000000710', pg_temp.e(26), pg_temp.u(16), pg_temp.d(2), null, '2026-11-13 12:00+08', 'pending', 'uir b tail edge out'),
  ('26200000-0000-4000-8000-000000000711', pg_temp.e(26), pg_temp.u(16), pg_temp.d(2), null, '2026-11-09 20:00+08', 'pending', 'uir b before window');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select is(pg_temp.uirs(), '701', 'a DC of A reads the A UIR only');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0002","role":"authenticated"}', true);
select is(pg_temp.uirs(), '702,703,704,707,708,709,710,711', 'a DC of B reads the B UIRs (incl. the host-B / home-S one and the boundary ones), none of A or none null');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0003","role":"authenticated"}', true);
select is(pg_temp.uirs(), '701', 'an SA of A reads the A UIR only');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0004","role":"authenticated"}', true);
select is(pg_temp.uirs(), '701', 'the linked (alias) login of that SA reads the same');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0005","role":"authenticated"}', true);
select is(pg_temp.uirs(), '701,702,703,704,707,708,709,710,711', 'a head SA of the client reads A + B (not the store-less null-detachment rows)');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0006","role":"authenticated"}', true);
select is(pg_temp.uirs(), '705', 'SA2 (store S) reads the null-detachment store-S UIR only, NOT the host-B UIR with home store S');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0007","role":"authenticated"}', true);
select is(pg_temp.uirs(), '708', 'a guard reads their own UIR only');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0008","role":"authenticated"}', true);
select is(pg_temp.uirs(), '701,702,703,704,705,706,707,708,709,710,711', 'an admin reads every UIR');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0009","role":"authenticated"}', true);
select is(pg_temp.uirs(), '701,702,703,704,705,706,707,708,709,710,711', 'a super_admin reads every UIR');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0010","role":"authenticated"}', true);
select is(pg_temp.uirs(), '701,702,703,704,705,706,707,708,709,710,711', 'a department_manager reads every UIR');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0011","role":"authenticated"}', true);
select is(pg_temp.uirs(), '', 'an unassigned supervisor reads nothing');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0012","role":"authenticated"}', true);
select is(pg_temp.uirs(), '', 'an inactive SA reads nothing');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0013","role":"authenticated"}', true);
select is(pg_temp.uirs(), '', 'an inactive admin reads nothing');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0014","role":"authenticated"}', true);
select is(pg_temp.uirs(), '702,703,704,707,708,709', 'a covering supervisor of B reads B UIRs dated inside the window PLUS the 12 h night tail: 00:30 the day after is IN (704), 11:59 is IN (709), 12:00 is OUT (710), and 20:00 the day BEFORE the window start stays OUT (711)');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0015","role":"authenticated"}', true);
select is(pg_temp.uirs(), '', 'a roles-stripped account with a live coverage row reads nothing');
reset role;
set local role anon;
select throws_ok($$ select count(*) from public.guard_uirs $$, '42501', null, 'anon cannot read UIRs');
reset role;

-- writes
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0003","role":"authenticated"}', true);
select is(pg_temp.upd_uir('26200000-0000-4000-8000-000000000702'), 0, 'an SA of A: UPDATE of a B UIR touches 0 rows');
select is(pg_temp.upd_uir('26200000-0000-4000-8000-000000000701'), 1, 'an SA of A: UPDATE of an A UIR works');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0014","role":"authenticated"}', true);
select is(pg_temp.upd_uir('26200000-0000-4000-8000-000000000703'), 0, 'a covering supervisor reads but cannot UPDATE the covered UIR');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0002","role":"authenticated"}', true);
select is(pg_temp.upd_uir('26200000-0000-4000-8000-000000000703'), 1, 'a DC of B: UPDATE of a B UIR works');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0006","role":"authenticated"}', true);
select is(pg_temp.upd_uir('26200000-0000-4000-8000-000000000707'), 0, 'SA2: UPDATE of the host-B / home-S UIR touches 0 rows');
select is(pg_temp.upd_uir('26200000-0000-4000-8000-000000000705'), 1, 'SA2: UPDATE of the null-detachment store-S UIR works');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0008","role":"authenticated"}', true);
select is(pg_temp.upd_uir('26200000-0000-4000-8000-000000000706'), 1, 'an admin: UPDATE of any UIR works');
reset role;

-- grammar read-all helper (invoker: the caller's own session)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0003","role":"authenticated"}', true);
select is(public.ai_grammar_viewer_reads_all('uir'), false, 'reads_all(uir): false for an SA + supervisor');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select is(public.ai_grammar_viewer_reads_all('uir'), false, 'reads_all(uir): false for a supervisor');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0008","role":"authenticated"}', true);
select is(public.ai_grammar_viewer_reads_all('uir'), true, 'reads_all(uir): true for an active admin');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0013","role":"authenticated"}', true);
select is(public.ai_grammar_viewer_reads_all('uir'), false, 'reads_all(uir): false for an inactive admin');
reset role;

-- actor check used by the grammar apply / reject functions (service_role): the UPDATE matrix for an explicit actor
set local role service_role;
select is(public.ai_grammar_actor_can_update_uir(pg_temp.u(3), null, pg_temp.d(1)), true,  'actor_can_update_uir: an SA of A on an A UIR');
select is(public.ai_grammar_actor_can_update_uir(pg_temp.u(3), null, pg_temp.d(2)), false, 'actor_can_update_uir: an SA of A on a B UIR');
select is(public.ai_grammar_actor_can_update_uir(pg_temp.u(6), '26200000-0000-4000-8000-0000000e0001', pg_temp.d(2)), false, 'actor_can_update_uir: SA2 on the host-B / home-S UIR');
select is(public.ai_grammar_actor_can_update_uir(pg_temp.u(6), '26200000-0000-4000-8000-0000000e0001', null), true, 'actor_can_update_uir: SA2 on a null-detachment store-S UIR');
select is(public.ai_grammar_actor_can_update_uir(pg_temp.u(8), null, pg_temp.d(2)), true,  'actor_can_update_uir: an active admin anywhere');
select is(public.ai_grammar_actor_can_update_uir(pg_temp.u(13), null, pg_temp.d(2)), false, 'actor_can_update_uir: an inactive admin nowhere');
reset role;

-- ---- coaching / rates SQL for a row-scoped viewer (Task 3 gaps) --------------------------------------------------------------------------
-- The app reads the viewer's readable UIR ids and the read-all flag in the VIEWER's session, then calls the service-role functions with them
-- (ai-grammar-actions.ts readableUirIds / viewerReadsAll). Same two steps here. Checks: UIR 701 (A, guard 21) and 702 (B, guard 22).
insert into public.ai_grammar_runs (id, kind, report_id, model, outcome, stage) values
  ('26200001-0000-4000-8000-000000000a01', 'uir', '26200000-0000-4000-8000-000000000701', 'test', 'ok', 'review'),
  ('26200001-0000-4000-8000-000000000a02', 'uir', '26200000-0000-4000-8000-000000000702', 'test', 'ok', 'review');
insert into public.ai_grammar_checks (id, kind, report_id, field, source_hash, original_text, suggested_text, categories, run_id) values
  ('26200001-0000-4000-8000-000000000b01', 'uir', '26200000-0000-4000-8000-000000000701', 'what_text', 'h701', 'A-ORIG-TEXT', 'A-SUGG-TEXT', array['grammar'], '26200001-0000-4000-8000-000000000a01'),
  ('26200001-0000-4000-8000-000000000b02', 'uir', '26200000-0000-4000-8000-000000000702', 'what_text', 'h702', 'B-ORIG-SECRET', 'B-SUGG-SECRET', array['grammar'], '26200001-0000-4000-8000-000000000a02');
create temp table rd (k text primary key, ids uuid[], allr boolean);
grant all on rd to public;
create function pg_temp.rate_guards(j jsonb) returns text language sql immutable as $$
  select coalesce(string_agg(right(x->>'guard_id', 2) || ':' || (x->>'checked') || '/' || (x->>'proposed'), ',' order by x->>'guard_id'), '') from jsonb_array_elements(j) x $$;
grant execute on function pg_temp.rate_guards(jsonb) to public;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0003","role":"authenticated"}', true);
insert into rd select 'sa', coalesce(array_agg(id), '{}'::uuid[]), public.ai_grammar_viewer_reads_all('uir') from public.guard_uirs where id::text like '26200000-0000-4000-8000-0000000%';
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0008","role":"authenticated"}', true);
insert into rd select 'admin', null, public.ai_grammar_viewer_reads_all('uir');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(pg_temp.rate_guards(public.ai_grammar_uir_guard_rates('2026-11-01', '2026-12-01', null, null, (select ids from rd where k = 'sa'), (select allr from rd where k = 'sa'))),
  '21:1/1', 'UIR guard rates as SA of A (ids + flag from the SA session): only the A UIR is counted, the B UIR is not');
select is(public.ai_grammar_guard_coaching(pg_temp.e(22), '2026-11-01', '2026-12-01', null, null, (select ids from rd where k = 'sa'), (select allr from rd where k = 'sa'))::text like '%B-%SECRET%', false,
  'UIR guard coaching as SA of A for the B guard: none of the B UIR''s text');
select is(jsonb_array_length(public.ai_grammar_guard_coaching(pg_temp.e(22), '2026-11-01', '2026-12-01', null, null, (select ids from rd where k = 'sa'), (select allr from rd where k = 'sa')) -> 'pairs'), 0,
  'UIR guard coaching as SA of A for the B guard: no pairs, no counts');
select is(public.ai_grammar_guard_coaching(pg_temp.e(21), '2026-11-01', '2026-12-01', null, null, (select ids from rd where k = 'sa'), (select allr from rd where k = 'sa'))::text like '%A-SUGG-TEXT%', true,
  'UIR guard coaching as SA of A for the A guard: the A UIR''s suggestion is there (not vacuous)');
select is(pg_temp.rate_guards(public.ai_grammar_uir_guard_rates('2026-11-01', '2026-12-01', null, null, (select ids from rd where k = 'admin'), (select allr from rd where k = 'admin'))),
  '21:1/1,22:1/1,23:0/0,24:0/0,26:0/0,30:0/0', 'UIR guard rates as an admin (read-all flag, null ids): every UIR guard, the B guard''s 1/1 included');
select is(public.ai_grammar_guard_coaching(pg_temp.e(22), '2026-11-01', '2026-12-01', null, null, (select ids from rd where k = 'admin'), (select allr from rd where k = 'admin'))::text like '%B-SUGG-SECRET%', true,
  'UIR guard coaching as an admin: the B UIR''s text is read');
reset role;

-- ---- UIR compliance numbers move both ways for an SA (Task 3 pin; PR-body note) ---------------------------------------------------------------
-- (1) fallback guard-day: guard 27 has a confirmed manual DTR fallback at A on 11-05 and a LIVE start sound-off at B the same Manila day. The fallback's
--     "no live start / day_off by this guard" NOT EXISTS is keyed by guard across sites: an admin sees the B start (fallback suppressed; the day counts
--     at B), an SA of A cannot (the fallback survives; the day counts at A).
-- (2) night-shift duty day: guard 28 has an NS start at B on 11-05 23:00 and a UIR at A at 05:00 on 11-06. Admin: the UIR counts for 11-05 (NS evidence
--     found); SA of A cannot see the B start, so it counts for 11-06.
set local session_replication_role = replica;
insert into public.dtr_entries (guard_id, detachment_id, work_date, status, hours_worked, shift, manually_edited_at, manually_edited_by, edit_reason_code, confirmed_by, confirmed_at) values
  (pg_temp.e(27), pg_temp.d(1), '2026-11-05', 'present', 8, 'DS', '2026-11-05 20:00+08', pg_temp.u(1), 'other', pg_temp.u(1), '2026-11-05 21:00+08');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  ('26200001-0000-4000-8000-000000000c01', pg_temp.e(27), pg_temp.u(16), pg_temp.d(2), 'DS', 'start', '2026-11-05 09:00+08'),
  ('26200001-0000-4000-8000-000000000c02', pg_temp.e(28), pg_temp.u(16), pg_temp.d(2), 'NS', 'start', '2026-11-05 23:00+08');
insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, store_id, incident_date, review_status, what_text) values
  ('26200001-0000-4000-8000-000000000d01', pg_temp.e(28), pg_temp.u(16), pg_temp.d(1), null, '2026-11-06 05:00+08', 'pending', 'ns uir at a');
set local session_replication_role = origin;
create function pg_temp.att(p_guard uuid, p_date date) returns text language sql stable as $$
  select coalesce(string_agg(right(detachment_id::text, 1), ',' order by detachment_id), '') from public.v_uir_guard_attendance where guard_id = p_guard and report_date = p_date $$;
create function pg_temp.dd(p_uir uuid) returns text language sql stable as $$ select coalesce((select duty_date::text from public.v_uir_duty_day where uir_id = p_uir), '') $$;
grant execute on function pg_temp.att(uuid, date), pg_temp.dd(uuid) to public;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0008","role":"authenticated"}', true);
select is(pg_temp.att(pg_temp.e(27), '2026-11-05'), '2', 'admin: the guard''s 11-05 attendance is the live start at B (the A fallback is suppressed)');
select is(pg_temp.dd('26200001-0000-4000-8000-000000000d01'), '2026-11-05', 'admin: the 05:00 UIR counts for the previous duty day (the B night-shift start is found)');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0003","role":"authenticated"}', true);
select is(pg_temp.att(pg_temp.e(27), '2026-11-05'), '1', 'SA of A: the same guard-day is the A fallback (the B live start is out of scope) - the number moves');
select is(pg_temp.dd('26200001-0000-4000-8000-000000000d01'), '2026-11-06', 'SA of A: the same UIR counts for its own date (the B night-shift start is out of scope) - the number moves');
reset role;

-- ---- uir_ref numbering (#723, migration 20270410100000) ----------------------------------------------------------------------------------------
-- Failure caught: generate_uir_ref() running as the filing guard, so it counts only that guard's own reports and the second guard of a day picks
-- the first one's uir_ref and is refused (23505 guard_uirs_uir_ref_key).
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0007","role":"authenticated"}', true);
select is(pg_temp.st($$ insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, incident_date, what_text)
  values ('26200002-0000-4000-8000-000000000001', pg_temp.e(30), pg_temp.u(7), pg_temp.d(1), '2026-12-20 09:00+08', 'ref one') $$), 'ok', 'a guard files the first UIR of a day');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0016","role":"authenticated"}', true);
select is(pg_temp.st($$ insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, incident_date, what_text)
  values ('26200002-0000-4000-8000-000000000002', pg_temp.e(21), pg_temp.u(16), pg_temp.d(1), '2026-12-20 10:00+08', 'ref two') $$), 'ok', 'a second guard files one for the same day');
reset role;
select is((select count(distinct uir_ref)::int from public.guard_uirs where id::text like '26200002-%'), 2, 'the two UIRs got different uir_ref values');
select is(has_function_privilege('authenticated', 'public.generate_uir_ref()', 'execute'), false, 'a signed-in session cannot execute generate_uir_ref() directly');
select is(has_function_privilege('anon', 'public.generate_uir_ref()', 'execute'), false, 'anon cannot execute generate_uir_ref() directly');

-- The report number is always set by the server for signed-in sessions. Failure caught: a signed-in session's own uir_ref being
-- stored on insert or edit, or a trusted writer losing the one it sends.
create function pg_temp.ref(p_n int) returns text language sql stable as $$
  select uir_ref from public.guard_uirs where id = ('26200002-0000-4000-8000-' || lpad(p_n::text, 12, '0'))::uuid $$;
create function pg_temp.seq(p_n int) returns int language sql stable as $$ select substring(pg_temp.ref(p_n) from '[0-9]+$')::int $$;
grant execute on function pg_temp.ref(int), pg_temp.seq(int) to public;

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0007","role":"authenticated"}', true);
select is(pg_temp.st($$ insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, incident_date, what_text, uir_ref)
  values ('26200002-0000-4000-8000-000000000003', pg_temp.e(30), pg_temp.u(7), pg_temp.d(1), '2026-12-20 11:00+08', 'ref three', 'UIR-20261220-0500') $$), 'ok', 'a guard insert that names its own uir_ref is accepted');
reset role;
select is(pg_temp.seq(3), pg_temp.seq(2) + 1, 'the stored number is the generated one, not the sent one');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0016","role":"authenticated"}', true);
select is(pg_temp.st($$ insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, incident_date, what_text)
  values ('26200002-0000-4000-8000-000000000004', pg_temp.e(21), pg_temp.u(16), pg_temp.d(1), '2026-12-20 12:00+08', 'ref four') $$), 'ok', 'the next guard still files one for that day');
reset role;

update public.guard_uirs set review_status = 'for_revision' where id = '26200002-0000-4000-8000-000000000001';
create temp table ref_before as select pg_temp.ref(1) as uir_ref;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0007","role":"authenticated"}', true);
update public.guard_uirs set review_status = 'pending', what_text = 'ref one revised', uir_ref = 'UIR-20261220-0600'
 where id = '26200002-0000-4000-8000-000000000001';
reset role;
select is((select what_text from public.guard_uirs where id = '26200002-0000-4000-8000-000000000001'), 'ref one revised', 'the guard''s revision edit lands');
select is(pg_temp.ref(1), (select uir_ref from ref_before), 'the same edit leaves uir_ref unchanged');

set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, incident_date, what_text, uir_ref)
  values ('26200002-0000-4000-8000-000000000005', pg_temp.e(21), pg_temp.u(16), pg_temp.d(1), '2026-12-20 13:00+08', 'ref five', 'UIR-20261220-0700');
select is(pg_temp.ref(5), 'UIR-20261220-0700', 'a service_role insert keeps the uir_ref it sends');
update public.guard_uirs set uir_ref = 'UIR-20261220-0701' where id = '26200002-0000-4000-8000-000000000005';
select is(pg_temp.ref(5), 'UIR-20261220-0701', 'a service_role update can change uir_ref');
reset role;

-- ---- uir_ref past 9999 (#762, migration 20270412110000) ------------------------------------------------------------------------------------------
-- Failure caught: the 4-character padding cutting a longer number. Past 9999 the numbers come out cut, and the loop's 100 tries reach only a
-- few cut ones (after 99999: 1000 and 1001), so the THIRD filing of the 99999 day is refused (23505 guard_uirs_uir_ref_key).
insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, incident_date, what_text, uir_ref) values
  ('26200002-0000-4000-8000-000000000006', pg_temp.e(21), pg_temp.u(16), pg_temp.d(1), '2026-12-21 08:00+08', 'ref at 9999', 'UIR-20261221-9999'),
  ('26200002-0000-4000-8000-000000000009', pg_temp.e(21), pg_temp.u(16), pg_temp.d(1), '2026-12-22 08:00+08', 'ref at 99999', 'UIR-20261222-99999'),
  ('26200002-0000-4000-8000-000000000013', pg_temp.e(21), pg_temp.u(16), pg_temp.d(1), '2026-12-23 08:00+08', 'ref at 9999 again', 'UIR-20261223-9999'),
  -- A report of ANOTHER day that holds the next number of the 23rd: the filing below finds it taken and has to try again.
  ('26200002-0000-4000-8000-000000000014', pg_temp.e(21), pg_temp.u(16), pg_temp.d(1), '2026-12-24 08:00+08', 'ref of the 23rd', 'UIR-20261223-10000');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0007","role":"authenticated"}', true);
select is(pg_temp.st($$ insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, incident_date, what_text)
  values ('26200002-0000-4000-8000-000000000007', pg_temp.e(30), pg_temp.u(7), pg_temp.d(1), '2026-12-21 09:00+08', 'ref after 9999') $$), 'ok', 'a guard files on a day that holds number 9999');
select is(pg_temp.st($$ insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, incident_date, what_text)
  values ('26200002-0000-4000-8000-000000000010', pg_temp.e(30), pg_temp.u(7), pg_temp.d(1), '2026-12-22 09:00+08', 'ref after 99999') $$), 'ok', 'a guard files on a day that holds number 99999');
select set_config('request.jwt.claims', '{"sub":"26200000-0000-4000-8000-0000000a0016","role":"authenticated"}', true);
select is(pg_temp.st($$ insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, incident_date, what_text)
  values ('26200002-0000-4000-8000-000000000008', pg_temp.e(21), pg_temp.u(16), pg_temp.d(1), '2026-12-21 10:00+08', 'ref after 10000') $$), 'ok', 'the next filing of that day lands too');
select is(pg_temp.st($$ insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, incident_date, what_text)
  values ('26200002-0000-4000-8000-000000000011', pg_temp.e(21), pg_temp.u(16), pg_temp.d(1), '2026-12-22 10:00+08', 'ref after 100000') $$), 'ok', 'the next filing of the 99999 day lands too');
select is(pg_temp.st($$ insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, incident_date, what_text)
  values ('26200002-0000-4000-8000-000000000012', pg_temp.e(21), pg_temp.u(16), pg_temp.d(1), '2026-12-22 11:00+08', 'ref after 100001') $$), 'ok', 'the third filing of the 99999 day is not refused');
insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, incident_date, what_text)
  values ('26200002-0000-4000-8000-000000000015', pg_temp.e(21), pg_temp.u(16), pg_temp.d(1), '2026-12-23 09:00+08', 'ref after a taken 10000');
reset role;
select is(array[pg_temp.ref(7), pg_temp.ref(8)], array['UIR-20261221-10000', 'UIR-20261221-10001'], 'after 9999 the numbers are 10000 and 10001, not cut to 4 digits');
select is(array[pg_temp.ref(10), pg_temp.ref(11)], array['UIR-20261222-100000', 'UIR-20261222-100001'], 'after 99999 the numbers are 100000 and 100001, not cut to 4 digits');
-- Failure caught: only the retry's padding still cutting, which no filing above reaches (10001 would be stored as 1000).
select is(pg_temp.ref(15), 'UIR-20261223-10001', 'when 10000 is already taken the next try is 10001, not cut to 4 digits');

select * from finish();
rollback;
