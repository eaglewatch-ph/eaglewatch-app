-- Proof for the batch C own-site write scope (migration 20261207100001_own_site_write_scope.sql; plan
-- docs/plans/2026-11-16-sa-scope-batch-c-own-site-writes.md, Task 1 + Revision 3), executed as the REAL session roles (`set local role` +
-- request.jwt.claims). Run by `supabase test db`. Everything rolls back; synthetic fixtures only (.invalid addresses, fixed UUIDs).
--
-- Under test
--   deviation_actions   read scoped (admin tier or own scope; no submitter arm), no INSERT grant / policy, public.record_deviation_action(...)
--   guard_soundoffs     filed_on_behalf, UPDATE / DELETE = admin tier OR (submitter AND NOT filed_on_behalf); the marker is DERIVED by a BEFORE
--                       INSERT OR UPDATE OF guard_id, submitted_by trigger for session callers below the admin tier (R1-B1 / R1-F1)
--   viewer_coverage_windows()
--   record_deviation_action `approved`   admin tier with reports-sa view + edit ONLY (owner 2026-12-21, migration 20270305100200): an SA / supervisor approving (their own
--                       justification included) is the live gap this closes; `reason` / `for_discipline` keep their own-site scope for SA and supervisor.
--
-- Users: 1 DC of A (supervisor) · 2 SA of A (sa+supervisor) · 3 sa-only of A · 4 head SA of client C1 (no assignment) · 5 coverer of B (supervisor)
--        6 admin · 7 department_manager (tier WITHOUT the literal admin) · 8 inactive SA of A · 9 plain guard · 10 plain guard (files for another)
--        11 SA of A who files for a guard, then loses site AND roles (still active) · 12 inactive coverer · 13 role-stripped coverer
-- Detachments: A, B (client C1), D (client C2). Deviation rows come from the real builders (dtr / sound-off / UIR / inspection fixtures as in
-- non_compliance_view.test.sql); every key / guard / date used below is read back from non_compliance_rows / non_compliance_view, never typed.
begin;
create extension if not exists pgtap with schema extensions;
select plan(306);

set local timezone = 'UTC';

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('26300000-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.e(n int) returns uuid language sql immutable as $$ select ('26300000-0000-4000-8000-0000000b' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.d(n int) returns uuid language sql immutable as $$ select ('26300000-0000-4000-8000-0000000d' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.so(n int) returns uuid language sql immutable as $$ select ('26300000-0000-4000-8000-0000000f' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.da(n int) returns uuid language sql immutable as $$ select ('26300000-0000-4000-8000-00000000' || lpad(n::text, 4, '0'))::uuid $$;
-- act as user n (the role is switched separately with `set local role`)
create function pg_temp.act(n int) returns void language plpgsql as $$
begin perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(n), 'role', 'authenticated')::text, true); end $$;
-- the SQLSTATE of a statement, or 'ok'
create function pg_temp.st(p_sql text) returns text language plpgsql as $$ begin execute p_sql; return 'ok'; exception when others then return sqlstate; end $$;
-- the deviation rows of the real readers (filled as the admin below): key + the row's own guard / date / category / kind
create temp table ev (row_key text, guard_id uuid, detachment_id uuid, row_date date, category text, kind text, row_uid text);
grant all on pg_temp.ev to public;
create function pg_temp.evk(p_det int, p_pat text) returns text language sql stable as $$
  select row_key from pg_temp.ev where detachment_id = pg_temp.d(p_det) and row_key like p_pat order by row_uid limit 1 $$;
create function pg_temp.evg(p_det int, p_pat text) returns uuid language sql stable as $$
  select guard_id from pg_temp.ev where detachment_id = pg_temp.d(p_det) and row_key like p_pat order by row_uid limit 1 $$;
create function pg_temp.evd(p_det int, p_pat text) returns date language sql stable as $$
  select row_date from pg_temp.ev where detachment_id = pg_temp.d(p_det) and row_key like p_pat order by row_uid limit 1 $$;
-- record_deviation_action's outcome code ('ok' or SQLSTATE) for explicit arguments
create function pg_temp.rda(p_key text, p_det uuid, p_date date, p_guard uuid, p_type text default 'reason', p_reason text default 'because')
returns text language plpgsql as $$
begin perform public.record_deviation_action(p_key, p_det, p_date, p_guard, 'mcdonalds', p_type, p_reason); return 'ok';
exception when others then return sqlstate; end $$;
-- ... for the row found by (detachment n, key pattern): every argument read from the fixture
create function pg_temp.try(p_det int, p_pat text, p_type text default 'reason', p_reason text default 'because') returns text language sql as $$
  select pg_temp.rda(pg_temp.evk(p_det, p_pat), pg_temp.d(p_det), pg_temp.evd(p_det, p_pat), pg_temp.evg(p_det, p_pat), p_type, p_reason) $$;
-- fixture keys of deviation_actions visible to the current role
create function pg_temp.vis() returns text language sql stable as $$
  select coalesce(string_agg(deviation_key, ',' order by deviation_key), '') from public.deviation_actions where deviation_key like 'k-%' $$;
-- rows an UPDATE / DELETE of a sound-off touched (0 = the policy hid it)
create function pg_temp.upd(n int) returns int language plpgsql as $$ declare c int; begin update public.guard_soundoffs set edit_reason_detail = 'x' where id = pg_temp.so(n); get diagnostics c = row_count; return c; end $$;
create function pg_temp.del(n int) returns int language plpgsql as $$ declare c int; begin delete from public.guard_soundoffs where id = pg_temp.so(n); get diagnostics c = row_count; return c; end $$;
-- a session INSERT of a sound-off for guard p_guard by user p_by; p_fob = the marker the CLIENT sends ('true' / 'false' / null = omitted)
create function pg_temp.ins(p_n int, p_guard uuid, p_by uuid, p_fob text, p_day text) returns text language plpgsql as $$
begin
  execute format('insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at%s) values (%L, %L, %L, %L, ''DS'', ''start'', %L%s)',
                 case when p_fob is null then '' else ', filed_on_behalf' end, pg_temp.so(p_n), p_guard, p_by, pg_temp.d(1), p_day || ' 09:00+00',
                 case when p_fob is null then '' else ', ' || p_fob end);
  return 'ok';
exception when others then return sqlstate; end $$;
-- ... same with the detachment (null allowed) and the sound-off type chosen; p_day is a full timestamp text (with offset)
create function pg_temp.insd(p_n int, p_guard uuid, p_by uuid, p_fob text, p_day text, p_det uuid, p_type text default 'start') returns text language plpgsql as $$
begin
  execute format('insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered%s) values (%L, %L, %L, %L, ''DS'', %L, %L, %s%s)',
                 case when p_fob is null then '' else ', filed_on_behalf' end, pg_temp.so(p_n), p_guard, p_by, p_det, p_type, p_day,
                 -- an End needs hours (the #2652 hours bound refuses a NULL-hours End from a session); a Start stays NULL
                 case when p_type = 'end' then '8' else 'null' end,
                 case when p_fob is null then '' else ', ' || p_fob end);
  return 'ok';
exception when others then return sqlstate; end $$;
-- #3224: a timestamp text relative to the transaction start (now() is fixed for the whole test, so the window edges are exact)
create function pg_temp.at(p_secs numeric) returns text language sql stable as $$ select (now() + p_secs * interval '1 second')::text $$;
-- the text of an insert of an OWN-style sound-off row; p_at is an SQL expression (e.g. 'now()', 'null'), p_extra = extra columns and values ('edit_reason_code', '''forgot''')
create function pg_temp.q(p_n int, p_guard uuid, p_by uuid, p_at text, p_type text default 'start', p_fob text default 'false', p_det uuid default null, p_col text default null, p_val text default null) returns text language sql stable as $$
  select format('insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered, filed_on_behalf%s) values (%L, %L, %L, %L, ''DS'', %L, %s, %s, %s%s)',
                case when p_col is null then '' else ', ' || p_col end, pg_temp.so(p_n), p_guard, p_by, coalesce(p_det, pg_temp.d(1)), p_type, p_at,
                case when p_type = 'end' then '8' else 'null' end, p_fob, case when p_val is null then '' else ', ' || p_val end) $$;
create function pg_temp.fob(n int) returns boolean language sql stable as $$ select filed_on_behalf from public.guard_soundoffs where id = pg_temp.so(n) $$;
create function pg_temp.win() returns text language sql stable as $$
  select coalesce(string_agg(right(detachment_id::text, 2) || '|' || covering_from || '|' || covering_until, ';' order by detachment_id, covering_from), '') from public.viewer_coverage_windows() $$;
grant execute on function pg_temp.u(int), pg_temp.e(int), pg_temp.d(int), pg_temp.so(int), pg_temp.da(int), pg_temp.act(int), pg_temp.st(text),
  pg_temp.evk(int, text), pg_temp.evg(int, text), pg_temp.evd(int, text), pg_temp.rda(text, uuid, date, uuid, text, text), pg_temp.try(int, text, text, text),
  pg_temp.vis(), pg_temp.upd(int), pg_temp.del(int), pg_temp.ins(int, uuid, uuid, text, text), pg_temp.insd(int, uuid, uuid, text, text, uuid, text), pg_temp.fob(int), pg_temp.win(), pg_temp.at(numeric),
  pg_temp.q(int, uuid, uuid, text, text, text, uuid, text, text) to public;

-- ---- users -------------------------------------------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role)
select pg_temp.u(n), 'pgtap-osw-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 14) n;
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['supervisor'],      status = 'active'   where id in (pg_temp.u(1), pg_temp.u(5));
update public.profiles set roles = array['sa','supervisor'], status = 'active'   where id in (pg_temp.u(2), pg_temp.u(4), pg_temp.u(11));
update public.profiles set roles = array['sa'],              status = 'active'   where id in (pg_temp.u(3), pg_temp.u(14));
update public.profiles set roles = array['admin'],           status = 'active'   where id = pg_temp.u(6);
-- user 6 holds the reports-sa view + edit right through a classification with no restriction on it (user 7, a department_manager, holds it by role)
update public.profiles set admin_classifications = array['deployment'] where id = pg_temp.u(6);
delete from public.admin_section_restrictions where classification = 'deployment' and section_key = 'reports-sa';
update public.profiles set roles = array['department_manager'], status = 'active' where id = pg_temp.u(7);
update public.profiles set roles = array['sa','supervisor'], status = 'inactive' where id = pg_temp.u(8);
update public.profiles set roles = array['guard'],           status = 'active'   where id in (pg_temp.u(9), pg_temp.u(10), pg_temp.u(13));
update public.profiles set roles = array['supervisor'],      status = 'inactive' where id = pg_temp.u(12);

-- UIRs-required switch (PR C): both clients REQUIRED with a NULL since (the Lacking rows below need it), written with the since trigger off.
alter table public.clients disable trigger clients_uirs_required_since_guard;
insert into public.clients (id, name, uirs_required) values
  ('26300000-0000-4000-8000-0000000c0001', 'pgTAP OSW client C1', true), ('26300000-0000-4000-8000-0000000c0002', 'pgTAP OSW client C2', true);
alter table public.clients enable trigger clients_uirs_required_since_guard;
-- A late start needs a SAVED DS window (migration 20270219100400): 08:00-16:00 at A, B and D, so the fixture Starts below (17:00 PHT) stay late in Manila time.
insert into public.detachments (id, name, area, city, client_id, start_date, duty_ds_start, duty_ds_end) values
  (pg_temp.d(1), 'pgTAP OSW A', 'NCR', 'Pgtap City', '26300000-0000-4000-8000-0000000c0001', '2025-01-01', '08:00', '16:00'),
  (pg_temp.d(2), 'pgTAP OSW B', 'NCR', 'Pgtap City', '26300000-0000-4000-8000-0000000c0001', '2025-01-01', '08:00', '16:00'),
  (pg_temp.d(3), 'pgTAP OSW D', 'NCR', 'Pgtap City', '26300000-0000-4000-8000-0000000c0002', '2025-01-01', '08:00', '16:00');
-- period-lock backstop fixtures: batch Bx, a CLOSED period 2026-03-01..15 and an OPEN one 03-16..31; detachment A is on Bx, B has no batch
insert into public.payroll_batches (id, batch_number, start_day, end_day, receive_hours_day, release_pay_day)
  values ('26300000-0000-4000-8000-0000000b0001', 9901, 1, 15, 16, 20);
insert into public.payroll_periods (period_code, start_date, end_date, batch_id, status) values
  ('PGTAP-OSW-P1', '2026-03-01', '2026-03-15', '26300000-0000-4000-8000-0000000b0001', 'closed'),
  ('PGTAP-OSW-P2', '2026-03-16', '2026-03-31', '26300000-0000-4000-8000-0000000b0001', 'open');
update public.detachments set batch_id = '26300000-0000-4000-8000-0000000b0001' where id = pg_temp.d(1);
-- employees: 1..13 = the accounts (4 and 2, 3, 8, 11 are 'sa'), 21.. = guards without a login (21 G1, 22 G2 dup-key, 23 missing_end, 24 seven_day,
-- 25 warning (5 days), 26 two_off, 27 warning (6 days), 31 at B, 41 at D)
insert into public.employees (id, employee_type, status, user_id)
select pg_temp.e(n), case when n in (2, 3, 4, 8, 11, 14) then 'sa' when n in (9, 10) then 'guard' else 'supervisor' end, 'on_duty', pg_temp.u(n)
  from generate_series(1, 14) n where n not in (6, 7);
insert into public.employees (id, employee_type, full_name, guard_code)
select pg_temp.e(n), 'guard', 'OSW Guard ' || n, 'OSW-' || n from unnest(array[21, 22, 23, 24, 25, 26, 27, 28, 29, 31, 41]) n;
-- guards 28 / 29: the admin-tier logins below are logins of these guards (one each: a second own Start of one guard is refused) (R5-B3: a no-session / admin-tier row of a login that is not the guard's own is derived filed_on_behalf = true, so "the value sent is kept" is only judged for an own login)
update public.employees set linked_user_ids = array[pg_temp.u(6)] where id = pg_temp.e(28);
update public.employees set linked_user_ids = array[pg_temp.u(7)] where id = pg_temp.e(29);
alter table public.detachment_supervisors disable trigger user;
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  (pg_temp.d(1), pg_temp.e(1), 'Detachment Commander'),
  (pg_temp.d(1), pg_temp.e(2), 'Security Assistant'),
  (pg_temp.d(1), pg_temp.e(3), 'Security Assistant'),
  (pg_temp.d(1), pg_temp.e(8), 'Security Assistant'),
  (pg_temp.d(1), pg_temp.e(11), 'Security Assistant');
alter table public.detachment_supervisors enable trigger user;
-- user 14: SA whose ONLY scope is a store assignment (the store sits at detachment D); employee 51: a login-less guard aliased to plain guard 9
insert into public.stores (id, name, area, client_id, detachment_id) values ('26300000-0000-4000-8000-0000000e0051', 'pgTAP OSW store D', 'NCR', null, pg_temp.d(3));
insert into public.sa_store_assignments (sa_id, store_id) values (pg_temp.e(14), '26300000-0000-4000-8000-0000000e0051');
-- Employee 51 is deliberately aliased to the login employee 9 holds as primary; trg_employees_one_holder_per_account (20261230100000) would
-- refuse that seed, so it is off for this one statement and back on before any behaviour under test runs.
alter table public.employees disable trigger trg_employees_one_holder_per_account;
insert into public.employees (id, employee_type, full_name, guard_code, linked_user_ids) values (pg_temp.e(51), 'guard', 'OSW Guard 51', 'OSW-51', array[pg_temp.u(9)]);
alter table public.employees enable trigger trg_employees_one_holder_per_account;
insert into public.sa_client_heads (employee_id, client_id) values (pg_temp.e(4), '26300000-0000-4000-8000-0000000c0001');
insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until, revoked_at) values
  (pg_temp.d(2), pg_temp.e(5),  '2026-11-10', '2026-11-12', null),
  (pg_temp.d(2), pg_temp.e(5),  '2026-11-20', '2026-11-22', null),
  (pg_temp.d(1), pg_temp.e(5),  '2026-11-01', '2026-11-05', now()),          -- revoked: never listed
  (pg_temp.d(2), pg_temp.e(12), '2026-11-10', '2026-11-12', null),           -- inactive account
  (pg_temp.d(2), pg_temp.e(13), '2026-11-10', '2026-11-12', null);           -- role-stripped account

-- ---- deviation fixtures (triggers off: the DTR derivation would rewrite hand-built rows) ----------------------------------------
set local session_replication_role = replica;
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  (pg_temp.so(901), pg_temp.e(21), pg_temp.u(10), pg_temp.d(1), 'DS', 'start', '2026-03-10 09:00+00'),   -- late start, G1 at A (also a uir-lacking)
  (pg_temp.so(902), pg_temp.e(22), pg_temp.u(10), pg_temp.d(1), 'DS', 'start', '2026-03-12 09:00+00'),   -- two late starts one day: ONE key, two rows
  (pg_temp.so(903), pg_temp.e(22), pg_temp.u(10), pg_temp.d(1), 'DS', 'start', '2026-03-12 09:30+00'),
  (pg_temp.so(904), pg_temp.e(31), pg_temp.u(10), pg_temp.d(2), 'DS', 'start', '2026-03-10 09:00+00'),   -- late start at B
  (pg_temp.so(905), pg_temp.e(41), pg_temp.u(10), pg_temp.d(3), 'DS', 'start', '2026-03-10 09:00+00');   -- late start at D
-- seven_day (G24, 03-01..03-07) · warning day_5 (G25, 03-20..03-24) · warning day_6 (G27, 03-18..03-23) · two_off (G26) · missing_end (G23)
insert into public.dtr_entries (guard_id, work_date, status, detachment_id, shift, time_in, time_out)
select pg_temp.e(24), d::date, 'present', pg_temp.d(1), 'DS', d + time '00:00', d + time '09:00' from generate_series('2026-03-01'::date, '2026-03-07'::date, interval '1 day') d;
insert into public.dtr_entries (guard_id, work_date, status, detachment_id, shift, time_in, time_out)
select pg_temp.e(25), d::date, 'present', pg_temp.d(1), 'DS', d + time '00:00', d + time '09:00' from generate_series('2026-03-20'::date, '2026-03-24'::date, interval '1 day') d;
insert into public.dtr_entries (guard_id, work_date, status, detachment_id, shift, time_in, time_out)
select pg_temp.e(27), d::date, 'present', pg_temp.d(1), 'DS', d + time '00:00', d + time '09:00' from generate_series('2026-03-18'::date, '2026-03-23'::date, interval '1 day') d;
insert into public.dtr_entries (guard_id, work_date, status, detachment_id, shift) values
  (pg_temp.e(26), '2026-03-10', 'day_off', pg_temp.d(1), 'DS'),
  (pg_temp.e(26), '2026-03-11', 'day_off', pg_temp.d(1), 'DS');
insert into public.dtr_entries (guard_id, work_date, status, detachment_id, shift, time_in, time_out) values
  (pg_temp.e(23), '2026-03-15', 'present', pg_temp.d(1), 'DS', '2026-03-15 00:00+00', null);
refresh materialized view public.v_dtr_consecutive_streaks;
insert into public.unmanned_post_reviews (id, detachment_id, work_date, shift, review_status) values
  ('26300000-0000-4000-8000-0000000e0001', pg_temp.d(1), '2026-03-05', 'DS', 'approved');
insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, review_status, incident_date) values
  ('26300000-0000-4000-8000-0000000e0002', pg_temp.e(21), pg_temp.u(10), pg_temp.d(1), 'for_revision', '2026-03-11 02:00+00');
insert into public.sa_inspections_sp (id, submitted_by, sa_id, guard_id, guard_name, store_id, submitted_at, bearing_rating, alertness_rating, logbook_rating, uir_rating, uniform_hygiene_deviations) values
  ('26300000-0000-4000-8000-0000000e0003', pg_temp.u(6), pg_temp.e(2), pg_temp.e(22), 'ignored typed name', pg_temp.d(1), '2026-03-14 03:00+00', 2, null, null, null, '[{"type":"haircut"}]');

-- sound-offs for the UPDATE / DELETE proof. fob = filed_on_behalf. 701/702 plain guard own · 703/704 plain guard filed for ANOTHER guard
-- 705/706 SA of A filed for a guard (fob) · 707/708 SA of A own report · 709/710 rows an admin-tier user may touch · 711 inactive SA's own row
-- 712 SA 11's row filed on behalf (fob, then the SA loses site + roles) · 713 SA 11's own report · 714 marker-flip probe · 715 admin flip probe
-- 716 someone else's row at A (SA of A is not its submitter) · 717 staff-filed row the SA tries to un-mark
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, filed_on_behalf) values
  (pg_temp.so(701), pg_temp.e(9),  pg_temp.u(9),  pg_temp.d(1), 'DS', 'start', '2026-01-02 09:00+00', false),
  (pg_temp.so(702), pg_temp.e(9),  pg_temp.u(9),  pg_temp.d(1), 'DS', 'start', '2026-01-03 09:00+00', false),
  (pg_temp.so(703), pg_temp.e(21), pg_temp.u(10), pg_temp.d(1), 'DS', 'start', '2026-01-02 09:00+00', false),
  (pg_temp.so(704), pg_temp.e(21), pg_temp.u(10), pg_temp.d(1), 'DS', 'start', '2026-01-03 09:00+00', false),
  (pg_temp.so(705), pg_temp.e(21), pg_temp.u(2),  pg_temp.d(1), 'DS', 'start', '2026-01-04 09:00+00', true),
  (pg_temp.so(706), pg_temp.e(21), pg_temp.u(2),  pg_temp.d(1), 'DS', 'start', '2026-01-05 09:00+00', true),
  (pg_temp.so(707), pg_temp.e(2),  pg_temp.u(2),  pg_temp.d(1), 'DS', 'start', '2026-01-06 09:00+00', false),
  (pg_temp.so(708), pg_temp.e(2),  pg_temp.u(2),  pg_temp.d(1), 'DS', 'start', '2026-01-07 09:00+00', false),
  (pg_temp.so(709), pg_temp.e(9),  pg_temp.u(9),  pg_temp.d(1), 'DS', 'start', '2026-01-08 09:00+00', false),
  (pg_temp.so(710), pg_temp.e(9),  pg_temp.u(9),  pg_temp.d(1), 'DS', 'start', '2026-01-09 09:00+00', false),
  (pg_temp.so(711), pg_temp.e(8),  pg_temp.u(8),  pg_temp.d(1), 'DS', 'start', '2026-01-10 09:00+00', false),
  (pg_temp.so(712), pg_temp.e(21), pg_temp.u(11), pg_temp.d(1), 'DS', 'start', '2026-01-11 09:00+00', true),
  (pg_temp.so(713), pg_temp.e(11), pg_temp.u(11), pg_temp.d(1), 'DS', 'start', '2026-01-12 09:00+00', false),
  (pg_temp.so(714), pg_temp.e(9),  pg_temp.u(9),  pg_temp.d(1), 'DS', 'start', '2026-01-13 09:00+00', false),
  (pg_temp.so(715), pg_temp.e(21), pg_temp.u(2),  pg_temp.d(1), 'DS', 'start', '2026-01-14 09:00+00', true),
  (pg_temp.so(716), pg_temp.e(9),  pg_temp.u(9),  pg_temp.d(1), 'DS', 'start', '2026-01-15 09:00+00', false),
  (pg_temp.so(717), pg_temp.e(21), pg_temp.u(2),  pg_temp.d(1), 'DS', 'start', '2026-01-16 09:00+00', true);
-- #3210 R2-B3 (20270123100100_dtr_resolve_period_open_start_db.sql): the database refuses a guard's OWN Start while their latest Start has no later End. The own-report probes below (e2 and e9 file their own Starts
-- through the session) used to land over these open fixture Starts; an End after the last of them keeps those probes testing the INSERT policy / the derived marker, not the new rule (that one is proved in guard_soundoff_locked_writes.test.sql).
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered, filed_on_behalf) values
  (pg_temp.so(720), pg_temp.e(2), pg_temp.u(2), pg_temp.d(1), 'DS', 'end', '2026-01-20 17:00+00', 8, false),
  (pg_temp.so(721), pg_temp.e(9), pg_temp.u(9), pg_temp.d(1), 'DS', 'end', '2026-01-20 17:00+00', 8, false);

-- deviation_actions fixtures for the read scope (fixed keys 'k-...'). 'k-b-dc' = the DC of A's OWN row from a site it no longer covers.
insert into public.deviation_actions (id, deviation_key, action_type, reason, submitted_by, detachment_id) values
  (pg_temp.da(1), 'k-a',    'reason', 'at A', pg_temp.u(1), pg_temp.d(1)),
  (pg_temp.da(2), 'k-b',    'reason', 'at B', pg_temp.u(6), pg_temp.d(2)),
  (pg_temp.da(3), 'k-d',    'reason', 'at D', pg_temp.u(6), pg_temp.d(3)),
  (pg_temp.da(4), 'k-null', 'reason', 'no site', pg_temp.u(6), null),
  (pg_temp.da(5), 'k-b-dc', 'reason', 'former site', pg_temp.u(1), pg_temp.d(2));

-- SA 11 loses its site AND its roles (the profile stays active): the R3-3 case
delete from public.detachment_supervisors where employee_id = pg_temp.e(11);
update public.profiles set roles = array['guard'] where id = pg_temp.u(11);

-- ---- the real readers, as the admin: the deviation rows every proof below is built from ----------------------------------------
set local role authenticated;
select pg_temp.act(6);
insert into pg_temp.ev (row_key, guard_id, detachment_id, row_date, category, kind, row_uid)
select r.row_key, r.guard_id, r.detachment_id, r.row_date, r.category, r.kind, r.row_uid
  from public.non_compliance_rows(array[pg_temp.d(1), pg_temp.d(2), pg_temp.d(3)], '2026-03-01', '2026-03-31', 'mcdonalds') r;
insert into pg_temp.ev (row_key, guard_id, detachment_id, row_date, category, kind, row_uid)
select a->>'action_key', (a->>'guard_id')::uuid, (a->>'detachment_id')::uuid, (a->>'latest_work_date')::date, 'warning', 'day_' || (a->>'current_streak'), 'warning:' || (a->>'action_key')
  from jsonb_array_elements(public.non_compliance_view(array[pg_temp.d(1), pg_temp.d(2), pg_temp.d(3)], '2026-03-01', '2026-03-31', 'mcdonalds', null, null, '{}'::jsonb)->'duty_warnings') a;
reset role;

-- fixture sanity: every family exists under the keys the readers produced (not vacuous)
select is((select count(*)::int from pg_temp.ev where detachment_id = pg_temp.d(1) and row_key like 'late_start:%'), 3, 'fixture: A has 3 late-start rows (G1 + the two of G2)');
select is((select count(distinct row_key)::int from pg_temp.ev where detachment_id = pg_temp.d(1) and row_key like 'late_start:%'), 2, 'fixture: ... under 2 keys (the duplicate-key pair shares one)');
select is((select count(distinct (guard_id, detachment_id, category, kind))::int from pg_temp.ev where row_key = pg_temp.evk(1, 'late_start:' || pg_temp.e(22) || '%')), 1,
          'duplicate-key rows all carry the same guard / detachment / category / kind (limit 1 is safe)');
select is((select string_agg(distinct split_part(row_key, ':', 1), ',' order by split_part(row_key, ':', 1)) from pg_temp.ev where detachment_id = pg_temp.d(1)),
          'insp-bearing,insp-haircut,late_start,missing_end,seven_day,two_off,uir-for_revision,uir-lacking,unmanned,warning',
          'fixture: every key family exists at A (unmanned, late_start, missing_end, seven_day, two_off, uir-for_revision, uir-lacking, insp-*, warning:duty)');
select is((select string_agg(kind, ',' order by kind) from pg_temp.ev where category = 'warning' and detachment_id = pg_temp.d(1)), 'day_5,day_6', 'fixture: warnings of streak 5 and 6');

-- ==== privileges ====================================================================================================================
select ok(not has_table_privilege('authenticated', 'public.deviation_actions', 'INSERT') and not has_table_privilege('authenticated', 'public.deviation_actions', 'UPDATE')
          and not has_table_privilege('authenticated', 'public.deviation_actions', 'DELETE'), 'deviation_actions: authenticated has NO insert / update / delete privilege');
select ok(has_table_privilege('authenticated', 'public.deviation_actions', 'SELECT'), 'deviation_actions: authenticated keeps SELECT');
select ok(not has_table_privilege('anon', 'public.deviation_actions', 'SELECT'), 'deviation_actions: anon has no SELECT');
select ok(has_table_privilege('service_role', 'public.deviation_actions', 'INSERT'), 'deviation_actions: service_role keeps INSERT');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'deviation_actions' and cmd = 'INSERT'), 0, 'deviation_actions: no INSERT policy remains');
select ok(has_function_privilege('authenticated', 'public.record_deviation_action(text, uuid, date, uuid, text, text, text)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.record_deviation_action(text, uuid, date, uuid, text, text, text)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.record_deviation_action(text, uuid, date, uuid, text, text, text)', 'EXECUTE'),
          'record_deviation_action: executable by authenticated + service_role, not anon');
select ok(has_function_privilege('authenticated', 'public.viewer_coverage_windows()', 'EXECUTE')
          and has_function_privilege('service_role', 'public.viewer_coverage_windows()', 'EXECUTE')
          and not has_function_privilege('anon', 'public.viewer_coverage_windows()', 'EXECUTE'),
          'viewer_coverage_windows: executable by authenticated + service_role, not anon');
select is((select p.prosecdef::text || '/' || p.provolatile::text || '/' || array_to_string(p.proconfig, ',') from pg_proc p where p.oid = 'public.record_deviation_action(text, uuid, date, uuid, text, text, text)'::regprocedure),
          'true/v/search_path=""', 'record_deviation_action: SECURITY DEFINER, VOLATILE, search_path pinned empty');
select is((select p.prosecdef::text || '/' || p.provolatile::text || '/' || array_to_string(p.proconfig, ',') from pg_proc p where p.oid = 'public.viewer_coverage_windows()'::regprocedure),
          'true/s/search_path=""', 'viewer_coverage_windows: SECURITY DEFINER, STABLE, search_path pinned empty');
select is((select pg_get_function_result('public.record_deviation_action(text, uuid, date, uuid, text, text, text)'::regprocedure)), 'TABLE(id uuid, guard_id uuid)', 'record_deviation_action returns (id, guard_id)');
select ok(exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'guard_soundoffs' and column_name = 'filed_on_behalf'
                    and is_nullable = 'NO' and column_default = 'false' and data_type = 'boolean'), 'guard_soundoffs.filed_on_behalf boolean NOT NULL default false');

-- ==== record_deviation_action ========================================================================================================
set local role authenticated;

-- SA of A (user 2: sa + supervisor)
select pg_temp.act(2);
select is(pg_temp.try(1, 'late_start:' || pg_temp.e(21) || '%'),                   'ok',    'SA of A: reason on a real A row');
select is(pg_temp.try(1, 'late_start:' || pg_temp.e(21) || '%', 'for_discipline', null), 'ok', 'SA of A: for_discipline (no reason needed)');
select is(pg_temp.try(1, 'late_start:' || pg_temp.e(21) || '%', 'approved'),        '42501', 'SA of A (sa + supervisor): approved -> 42501 (admin tier only; their own justification included)');
select is(pg_temp.try(1, 'late_start:' || pg_temp.e(22) || '%'),                    'ok',    'duplicate-key rows (two late starts, one day): the key resolves (limit 1)');
select is(pg_temp.try(1, 'missing_end:%'),                                          'ok',    'family missing_end');
select is(pg_temp.try(1, 'seven_day:%'),                                            'ok',    'family seven_day');
select is(pg_temp.try(1, 'two_off:%'),                                              'ok',    'family two_off');
select is(pg_temp.try(1, 'unmanned:%'),                                             'ok',    'family unmanned (no guard)');
select is(pg_temp.try(1, 'uir-for_revision:%'),                                     'ok',    'family uir-for_revision');
select is(pg_temp.try(1, 'uir-lacking:%'),                                          'ok',    'family uir-lacking');
select is(pg_temp.try(1, 'insp-haircut:%'),                                         'ok',    'family insp-<kind>');
select is(pg_temp.try(1, 'warning:duty:' || pg_temp.e(25) || '%'),                  'ok',    'family warning:duty (streak 5)');
select is(pg_temp.try(1, 'warning:duty:' || pg_temp.e(27) || '%'),                  'ok',    'family warning:duty (streak 6)');
-- the hints that lie
select is(pg_temp.rda(pg_temp.evk(2, 'late_start:%'), pg_temp.d(1), pg_temp.evd(2, 'late_start:%'), pg_temp.evg(2, 'late_start:%')), 'P0002', 'SA of A: A detachment + a B key -> P0002');
select is(pg_temp.rda(pg_temp.evk(2, 'late_start:%'), pg_temp.d(2), pg_temp.evd(2, 'late_start:%'), pg_temp.evg(2, 'late_start:%')), '42501', 'SA of A: B detachment (a real B row) -> 42501');
select is(pg_temp.rda(pg_temp.evk(3, 'late_start:%'), pg_temp.d(3), pg_temp.evd(3, 'late_start:%'), pg_temp.evg(3, 'late_start:%')), '42501', 'SA of A: D detachment -> 42501');
select is(pg_temp.rda(pg_temp.evk(1, 'late_start:' || pg_temp.e(21) || '%'), null, pg_temp.evd(1, 'late_start:' || pg_temp.e(21) || '%'), pg_temp.evg(1, 'late_start:' || pg_temp.e(21) || '%')),
          '22023', 'SA of A: NULL detachment -> 22023');
select is(pg_temp.rda(pg_temp.evk(1, 'late_start:' || pg_temp.e(21) || '%'), pg_temp.d(1), pg_temp.evd(1, 'late_start:' || pg_temp.e(21) || '%'), pg_temp.e(22)), 'P0002', 'wrong guard (another real guard) -> P0002');
select is(pg_temp.rda(pg_temp.evk(1, 'late_start:' || pg_temp.e(21) || '%'), pg_temp.d(1), pg_temp.evd(1, 'late_start:' || pg_temp.e(21) || '%'), null), 'P0002', 'missing guard for a guard row -> P0002');
select is(pg_temp.rda(pg_temp.evk(1, 'late_start:' || pg_temp.e(21) || '%'), pg_temp.d(1), pg_temp.evd(1, 'late_start:' || pg_temp.e(21) || '%') + 1, pg_temp.evg(1, 'late_start:' || pg_temp.e(21) || '%')),
          'P0002', 'wrong date (late_start) -> P0002');
select is(pg_temp.rda(pg_temp.evk(1, 'unmanned:%'), pg_temp.d(1), pg_temp.evd(1, 'unmanned:%') + 1, null), 'P0002', 'wrong date (unmanned) -> P0002');
select is(pg_temp.rda(pg_temp.evk(1, 'unmanned:%'), pg_temp.d(1), pg_temp.evd(1, 'unmanned:%'), pg_temp.e(21)), 'P0002', 'a guard on an unmanned row -> P0002');
select is(pg_temp.rda(pg_temp.evk(1, 'warning:duty:' || pg_temp.e(25) || '%'), pg_temp.d(1), pg_temp.evd(1, 'warning:duty:' || pg_temp.e(25) || '%') - 1, pg_temp.e(25)), 'P0002', 'wrong date (warning:duty) -> P0002');
select is(pg_temp.rda(pg_temp.evk(1, 'warning:duty:' || pg_temp.e(25) || '%'), pg_temp.d(1), pg_temp.evd(1, 'warning:duty:' || pg_temp.e(25) || '%'), pg_temp.e(27)), 'P0002', 'wrong guard (warning:duty) -> P0002');
select is(pg_temp.rda(pg_temp.evk(1, 'warning:duty:' || pg_temp.e(25) || '%'), pg_temp.d(1), pg_temp.evd(1, 'warning:duty:' || pg_temp.e(25) || '%'), null), 'P0002', 'no guard (warning:duty) -> P0002');
select is(pg_temp.rda('warning:duty:' || pg_temp.e(24) || ':2026-03-07', pg_temp.d(1), '2026-03-07', pg_temp.e(24)), 'P0002', 'a 7-day streak is not a duty warning -> P0002');
select is(pg_temp.rda('late_start:' || pg_temp.e(21) || ':2026-03-10', pg_temp.d(1), '2026-03-10', pg_temp.e(21)), 'ok', 'control: the typed form of the key resolves (the typed key IS the reader key)');
select is(pg_temp.rda('late_start:' || pg_temp.e(21) || ':2026-03-10 ', pg_temp.d(1), '2026-03-10', pg_temp.e(21)), 'P0002', 'a key that differs by a character -> P0002');
-- validation
select is(pg_temp.try(1, 'late_start:' || pg_temp.e(21) || '%', 'approved', null),    '22023', 'approved without a reason -> 22023');
select is(pg_temp.try(1, 'late_start:' || pg_temp.e(21) || '%', 'approved', '   '),   '22023', 'approved with a blank reason -> 22023');
select is(pg_temp.try(1, 'late_start:' || pg_temp.e(21) || '%', 'reason', ''),        '22023', 'reason with an empty reason -> 22023');
select is(pg_temp.try(1, 'late_start:' || pg_temp.e(21) || '%', 'reason', repeat('x', 2001)), '22023', 'reason over 2,000 characters -> 22023');
select is(pg_temp.try(1, 'late_start:' || pg_temp.e(21) || '%', 'reason', repeat('x', 2000)), 'ok',    'reason of exactly 2,000 characters is accepted');
select is(pg_temp.try(1, 'late_start:' || pg_temp.e(21) || '%', 'deleted', 'x'),      '22023', 'unknown action type -> 22023');
select is(pg_temp.rda(null, pg_temp.d(1), '2026-03-10', pg_temp.e(21)),               '22023', 'null key -> 22023');
select is(pg_temp.rda(pg_temp.evk(1, 'late_start:' || pg_temp.e(21) || '%'), pg_temp.d(1), null, pg_temp.e(21)), '22023', 'null row date -> 22023');
-- not just the DC of A
select pg_temp.act(3);
select is(pg_temp.try(1, 'late_start:' || pg_temp.e(21) || '%'),                      'ok',    'sa-only caller (no supervisor role) passes the readers'' internal gate: reason ok');
select is(pg_temp.try(1, 'warning:duty:' || pg_temp.e(25) || '%'),                    'ok',    'sa-only caller: reason on a warning (get_current_duty_streaks gate) ok');
select is(pg_temp.try(1, 'late_start:' || pg_temp.e(21) || '%', 'for_discipline', null), 'ok', 'sa-only caller: for_discipline ok');
select is(pg_temp.try(1, 'late_start:' || pg_temp.e(21) || '%', 'approved'),           '42501', 'sa-only caller: approved -> 42501');
select pg_temp.act(1);
select is(pg_temp.try(1, 'late_start:' || pg_temp.e(21) || '%', 'approved'),           '42501', 'DC of A (supervisor): approved at A -> 42501 (admin tier only)');
select is(pg_temp.try(1, 'late_start:' || pg_temp.e(21) || '%'),                       'ok',    'DC of A: reason at A');
select is(pg_temp.try(2, 'late_start:%', 'approved'),                                  '42501', 'DC of A: approved at B -> 42501');
select is(pg_temp.try(2, 'late_start:%'),                                              '42501', 'DC of A: reason at B -> 42501');
select pg_temp.act(4);
select is(pg_temp.try(2, 'late_start:%', 'approved'),                                  '42501', 'head SA of C1: approved at B (head scope) -> 42501 (admin tier only)');
select is(pg_temp.try(2, 'late_start:%'),                                              'ok',    'head SA of C1: reason at B (head scope, no assignment) still works');
select is(pg_temp.try(1, 'late_start:' || pg_temp.e(21) || '%'),                       'ok',    'head SA of C1: reason at A');
select is(pg_temp.try(3, 'late_start:%'),                                              '42501', 'head SA of C1: reason at D (other client) -> 42501');
select is(pg_temp.try(3, 'late_start:%', 'approved'),                                  '42501', 'head SA of C1: approved at D -> 42501');
select pg_temp.act(5);
select is(pg_temp.try(2, 'late_start:%'),                                              '42501', 'coverer of B: reason at B -> 42501');
select is(pg_temp.try(2, 'late_start:%', 'approved'),                                  '42501', 'coverer of B: approved at B -> 42501');
select is(pg_temp.try(2, 'late_start:%', 'for_discipline', null),                      '42501', 'coverer of B: for_discipline at B -> 42501');
select pg_temp.act(6);
select is(pg_temp.try(1, 'late_start:' || pg_temp.e(21) || '%', 'approved'),           'ok',    'admin: approved at A');
select is(pg_temp.try(2, 'late_start:%'),                                              'ok',    'admin: reason at B');
select is(pg_temp.try(3, 'late_start:%', 'for_discipline', null),                      'ok',    'admin: for_discipline at D');
select is(pg_temp.try(1, 'warning:duty:' || pg_temp.e(27) || '%', 'approved'),         'ok',    'admin: approved on a warning');
select is(pg_temp.rda(pg_temp.evk(1, 'late_start:' || pg_temp.e(21) || '%'), null, '2026-03-10', pg_temp.e(21)), '22023', 'admin: NULL detachment -> 22023 too');
select is(pg_temp.rda('late_start:' || pg_temp.e(21) || ':2026-03-10', pg_temp.d(3), '2026-03-10', pg_temp.e(21)), 'P0002', 'admin: a row that does not exist at that detachment -> P0002');
select pg_temp.act(7);
select is(pg_temp.try(3, 'late_start:%', 'approved'),                                  'ok',    'department_manager (tier without the admin literal): approved at D');
select is(pg_temp.try(2, 'late_start:%'),                                              'ok',    'department_manager: reason at B');
-- an admin WITHOUT the reports-sa edit / view right: refused for `approved` (the same approver rule as 7th-Day Duty), `reason` unchanged
reset role;
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('deployment', 'reports-sa', 'write');
set local role authenticated;
select pg_temp.act(6);
select is(pg_temp.try(1, 'late_start:' || pg_temp.e(21) || '%', 'approved'),           '42501', 'admin with reports-sa view only (write-restricted): approved -> 42501');
select is(pg_temp.try(1, 'late_start:' || pg_temp.e(21) || '%'),                       'ok',    'admin with reports-sa view only: reason still works');
reset role;
update public.admin_section_restrictions set restricted_action = 'read' where classification = 'deployment' and section_key = 'reports-sa';
set local role authenticated;
select pg_temp.act(6);
select is(pg_temp.try(1, 'late_start:' || pg_temp.e(21) || '%', 'approved'),           '42501', 'admin who cannot view reports-sa (read-restricted): approved -> 42501');
reset role;
delete from public.admin_section_restrictions where classification = 'deployment' and section_key = 'reports-sa';
set local role authenticated;
select pg_temp.act(6);
select is(pg_temp.try(1, 'late_start:' || pg_temp.e(21) || '%', 'approved'),           'ok',    'admin: approved again once the restriction is lifted (allow control)');
select pg_temp.act(8);
select is(pg_temp.try(1, 'late_start:' || pg_temp.e(21) || '%'),                       '42501', 'inactive SA of A -> 42501');
select pg_temp.act(9);
select is(pg_temp.try(1, 'late_start:' || pg_temp.e(21) || '%'),                       '42501', 'plain guard -> 42501');
-- service role: no auth.uid()
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(pg_temp.try(1, 'late_start:' || pg_temp.e(21) || '%'),                       '42501', 'service_role (auth.uid() is null) -> 42501');
reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select is(pg_temp.st('select public.record_deviation_action(''k'', null, null, null, null, ''reason'', ''x'')'), '42501', 'anon: no EXECUTE -> 42501');
select is(pg_temp.st('select * from public.viewer_coverage_windows()'),               '42501', 'anon: viewer_coverage_windows -> 42501');
reset role;

-- what was stored is the SERVER row (guard / category / kind), by every family the SA of A wrote
select is((select count(*)::int from public.deviation_actions where submitted_by = pg_temp.u(2) and deviation_key not like 'k-%'), 14, 'user 2 wrote 14 actions (the accepted calls above; refusals wrote nothing)');
select is((select count(distinct da.id)::int
             from public.deviation_actions da
             join pg_temp.ev e on e.row_key = da.deviation_key and e.detachment_id = da.detachment_id and e.guard_id is not distinct from da.guard_id
                              and e.category = da.deviation_category and e.kind = da.deviation_kind
            where da.submitted_by = pg_temp.u(2)), 14, 'stored guard / detachment / category / kind equal the reader row for every accepted call');
select is((select string_agg(distinct deviation_kind, ',' order by deviation_kind) from public.deviation_actions where submitted_by = pg_temp.u(2) and deviation_category = 'warning'),
          'day_5,day_6', 'warning rows are stored as day_5 / day_6 (the payload IAS prefill copies)');
select is((select count(*)::int from public.deviation_actions where deviation_key like 'warning:duty:%' and deviation_category = 'warning' and guard_id is not null), 4,
          'every warning row carries its category and the server guard (user 2: 2, user 3: 1, admin: 1)');
select is((select reason from public.deviation_actions where submitted_by = pg_temp.u(2) and action_type = 'reason' and length(reason) = 2000), repeat('x', 2000), 'a 2,000-char reason is stored whole');
select is((select count(*)::int from public.deviation_actions where submitted_by = pg_temp.u(2) and action_type = 'for_discipline' and reason is null), 1, 'for_discipline without a reason stores a null reason');
select is((select count(*)::int from public.deviation_actions where deviation_key = pg_temp.evk(2, 'late_start:%') and detachment_id = pg_temp.d(1)), 0, 'no row was ever stored for the B key under A');
select is((select count(*)::int from public.deviation_actions where detachment_id is null and deviation_key not like 'k-%'), 0, 'no null-detachment action was written');
select is((select count(*)::int from public.deviation_actions where submitted_by = pg_temp.u(5) or submitted_by = pg_temp.u(8) or submitted_by = pg_temp.u(9)), 0, 'coverer, inactive and guard wrote nothing');

-- timing of one call under an SA JWT (local stack, fixture-sized data; the number is reported in the PR, not asserted)
set local role authenticated;
select pg_temp.act(2);
create temp table osw_timing (ms numeric);
grant all on osw_timing to public;
do $t$
declare t0 timestamptz := clock_timestamp(); r text;
begin
  r := pg_temp.try(1, 'late_start:' || pg_temp.e(21) || '%');
  insert into osw_timing values (extract(epoch from clock_timestamp() - t0) * 1000);
end $t$;
select ok((select ms from osw_timing) < 300, 'record_deviation_action under an SA JWT takes < 300 ms on the local stack');
reset role;

-- ==== direct insert: no grant =========================================================================================================
set local role authenticated;
select pg_temp.act(2);
select is(pg_temp.st($$ insert into public.deviation_actions (deviation_key, action_type, reason, submitted_by, detachment_id) values ('x', 'reason', 'r', '$$ || pg_temp.u(2) || $$', '$$ || pg_temp.d(1) || $$') $$),
          '42501', 'SA of A: direct insert into deviation_actions -> 42501 (no grant)');
select pg_temp.act(6);
select is(pg_temp.st($$ insert into public.deviation_actions (deviation_key, action_type, reason, submitted_by, detachment_id) values ('x', 'reason', 'r', '$$ || pg_temp.u(6) || $$', '$$ || pg_temp.d(1) || $$') $$),
          '42501', 'admin: direct insert into deviation_actions -> 42501 (no grant)');
select is(pg_temp.st($$ update public.deviation_actions set reason = 'z' $$), '42501', 'admin: update of deviation_actions -> 42501 (never granted)');
select is(pg_temp.st($$ delete from public.deviation_actions $$), '42501', 'admin: delete from deviation_actions -> 42501 (never granted)');
reset role;

-- ==== deviation_actions SELECT ========================================================================================================
set local role authenticated;
select pg_temp.act(1);
select is(pg_temp.vis(), 'k-a',               'DC of A: sees A only (not its own row from the site it no longer covers)');
select pg_temp.act(2);
select is(pg_temp.vis(), 'k-a',               'SA of A: A only');
select pg_temp.act(3);
select is(pg_temp.vis(), 'k-a',               'sa-only of A: A only');
select pg_temp.act(4);
select is(pg_temp.vis(), 'k-a,k-b,k-b-dc',    'head SA of C1: A + B (head scope), not D, not the null-site row');
select pg_temp.act(5);
select is(pg_temp.vis(), '',                  'coverer of B: no deviation actions at the covered site');
select pg_temp.act(6);
select is(pg_temp.vis(), 'k-a,k-b,k-b-dc,k-d,k-null', 'admin: every row, including the null-detachment row');
select pg_temp.act(7);
select is(pg_temp.vis(), 'k-a,k-b,k-b-dc,k-d,k-null', 'department_manager: every row, including the null-detachment row');
select pg_temp.act(8);
select is(pg_temp.vis(), '',                  'inactive SA of A: nothing');
select pg_temp.act(9);
select is(pg_temp.vis(), '',                  'plain guard: nothing');
reset role;
set local role anon;
select is(pg_temp.st('select count(*) from public.deviation_actions'), '42501', 'anon: no access to deviation_actions');
reset role;

-- ==== viewer_coverage_windows ======================================================================================================
set local role authenticated;
select pg_temp.act(5);
select is(pg_temp.win(), '02|2026-11-10|2026-11-12;02|2026-11-20|2026-11-22'::text, 'coverer of B: its two B windows as tuples, the revoked A window excluded');
select pg_temp.act(1);
select is(pg_temp.win(), '',                  'DC of A (no coverage): none');
select pg_temp.act(12);
select is(pg_temp.win(), '',                  'inactive coverer: none');
select pg_temp.act(13);
select is(pg_temp.win(), '',                  'role-stripped coverer: none');
select pg_temp.act(6);
select is(pg_temp.win(), '',                  'admin (no coverage rows of their own): none');
select pg_temp.act(5);
select is((select count(*)::int from public.viewer_coverage_windows() w where w.detachment_id = pg_temp.d(1)), 0, 'revoked window never listed');
select is((select count(*)::int from public.viewer_coverage_windows() w, unnest(public.viewer_coverage_window_detachments(), public.viewer_coverage_window_froms(), public.viewer_coverage_window_untils()) a(d, f, u)
            where a.d = w.detachment_id and a.f = w.covering_from and a.u = w.covering_until), 2, 'tuples agree with the parallel window arrays');
reset role;

-- ==== guard_soundoffs UPDATE / DELETE ==================================================================================================
set local role authenticated;
select pg_temp.act(9);
select is(pg_temp.upd(701), 0, 'R1-B1 deny (no session UPDATE / DELETE policy, only the locked RPCs write): plain guard: updates its own row');
select is(pg_temp.del(702), 0, 'R1-B1 deny (no session UPDATE / DELETE policy, only the locked RPCs write): plain guard: deletes its own row');
select is(pg_temp.upd(716), 0, 'R1-B1 deny (no session UPDATE / DELETE policy, only the locked RPCs write): plain guard: updates another own row (control for the SA probes)');
select pg_temp.act(10);
select is(pg_temp.upd(703), 0, 'R1-B1 deny (no session UPDATE / DELETE policy, only the locked RPCs write): plain guard G2: updates a row it filed for ANOTHER guard (guard filings keep today''s right)');
select is(pg_temp.del(704), 0, 'R1-B1 deny (no session UPDATE / DELETE policy, only the locked RPCs write): plain guard G2: deletes a row it filed for another guard');
select is(pg_temp.upd(701), 0, 'plain guard G2: not another submitter''s row');
select pg_temp.act(2);
select is(pg_temp.upd(705), 0, 'SA of A: cannot UPDATE a row it filed on behalf of a guard (filed_on_behalf), even at its own site');
select is(pg_temp.del(706), 0, 'SA of A: cannot DELETE a row it filed on behalf of a guard');
select is(pg_temp.upd(707), 0, 'R1-B1 deny (no session UPDATE / DELETE policy, only the locked RPCs write): SA of A: updates its own report (not filed on behalf)');
select is(pg_temp.del(708), 0, 'R1-B1 deny (no session UPDATE / DELETE policy, only the locked RPCs write): SA of A: deletes its own report');
select is(pg_temp.upd(716), 0, 'SA of A: not a row of someone else at its own site (the session path is submitter-only)');
select is(pg_temp.upd(714), 0, 'SA of A: not the plain guard''s row');
select is(pg_temp.st($$ update public.guard_soundoffs set filed_on_behalf = false where id = '$$ || pg_temp.so(717) || $$' $$), 'ok', 'SA of A: the un-mark statement runs ...');
select is((select filed_on_behalf from public.guard_soundoffs where id = pg_temp.so(717)), true, '... but touched nothing: the row stays filed_on_behalf = true');
select pg_temp.act(9);
select is(pg_temp.st($$ update public.guard_soundoffs set filed_on_behalf = true where id = '$$ || pg_temp.so(714) || $$' $$), 'ok', 'R1-B1 deny: submitter: the flip statement matches no row (no session UPDATE policy)');
select is((select filed_on_behalf from public.guard_soundoffs where id = pg_temp.so(714)), false, 'the marker did not change');
select pg_temp.act(11);
-- SA 11 filed 712 for a guard and has since lost its site AND its roles (still active)
select is(pg_temp.upd(712), 0, 'SA 11 (lost site AND roles, still active): cannot UPDATE the row it filed on behalf');
select is(pg_temp.del(712), 0, 'SA 11 (lost site AND roles): cannot DELETE the row it filed on behalf');
select is(pg_temp.upd(713), 0, 'R1-B1 deny (no session UPDATE / DELETE policy, only the locked RPCs write): SA 11: its own report stays editable (own-report never depended on current roles)');
select pg_temp.act(8);
select is(pg_temp.upd(711), 0, 'inactive SA: cannot update even its own row');
select is(pg_temp.del(711), 0, 'inactive SA: cannot delete even its own row');
select pg_temp.act(7);
select is(pg_temp.upd(709), 0, 'R1-B1 deny (no session UPDATE / DELETE policy, only the locked RPCs write): department_manager: updates any row');
select is(pg_temp.del(710), 0, 'R1-B1 deny (no session UPDATE / DELETE policy, only the locked RPCs write): department_manager: deletes any row');
select is(pg_temp.upd(705), 0, 'R1-B1 deny (no session UPDATE / DELETE policy, only the locked RPCs write): department_manager: updates a staff-filed row');
select pg_temp.act(6);
select is(pg_temp.st($$ update public.guard_soundoffs set filed_on_behalf = false where id = '$$ || pg_temp.so(715) || $$' $$), 'ok', 'admin: may change the marker');
select is((select filed_on_behalf from public.guard_soundoffs where id = pg_temp.so(715)), true, 'R1-B1 deny: admin: a session UPDATE no longer changes the marker (only the locked RPCs / service role write)');
select is(pg_temp.del(706), 0, 'R1-B1 deny (no session UPDATE / DELETE policy, only the locked RPCs write): admin: deletes a staff-filed row');
-- The fixtures above ran with triggers off (session_replication_role = replica); the inserts below run with the real triggers on, as in production.
reset role;
set local session_replication_role = origin;
set local role authenticated;
-- createGuardSoundoffAsSA files through the SESSION client and sends the marker (the derivation agrees: another guard -> TRUE)
select pg_temp.act(2);
select is(pg_temp.st($$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, filed_on_behalf)
                        values ('$$ || pg_temp.so(750) || $$', '$$ || pg_temp.e(21) || $$', '$$ || pg_temp.u(2) || $$', '$$ || pg_temp.d(1) || $$', 'DS', 'start', '2026-01-30 09:00+00', true) $$),
          'ok', 'SA of A: the session insert accepts filed_on_behalf = true (the app''s own-site create path)');
select is((select filed_on_behalf from public.guard_soundoffs where id = pg_temp.so(750)), true, 'the marker is stored');
select is(pg_temp.upd(750), 0, 'the row just filed on behalf is not session-editable by its filer');
-- ==== R1-B1: the marker is DERIVED, never trusted as sent (BEFORE INSERT trigger) ================================================
-- Session callers below the admin tier: TRUE when the caller holds an active sa / supervisor profile and guard_id is not one of the caller's own
-- employee ids, else FALSE. Admin tier and the service role keep the value they send.
select is(pg_temp.ins(751, pg_temp.e(21), pg_temp.u(2), null,    '2026-02-01'), 'ok', 'SA of A: a direct insert for ANOTHER guard that omits the marker succeeds (the INSERT policy is unchanged) ...');
select is(pg_temp.ins(752, pg_temp.e(21), pg_temp.u(2), 'false', '2026-02-02'), 'ok', 'SA of A: ... and so does one that sends filed_on_behalf = false');
-- #3224: an OWN filing (derived marker false, so the SA here is judged like a guard) must carry the server's time: sent a few seconds before now()
select is(pg_temp.insd(753, pg_temp.e(2),  pg_temp.u(2), 'true',  pg_temp.at(-58), pg_temp.d(1)), 'ok', 'SA of A: filing for its OWN employee row with the marker true works ...');
select pg_temp.act(10);
-- FAILS IF the open-Start rule judges a guard the caller does not own (EWS02 instead of 42501, leaking that guard's open Start): e(21) has open fixture Starts
select is(pg_temp.insd(754, pg_temp.e(21), pg_temp.u(10), null,   pg_temp.at(-51), pg_temp.d(1)), '42501', 'plain guard G2: filing for another guard is refused by the INSERT policy, marker omitted');
select is(pg_temp.insd(755, pg_temp.e(21), pg_temp.u(10), 'true', pg_temp.at(-50), pg_temp.d(1)), '42501', 'plain guard G2: filing for another guard is refused, sending filed_on_behalf = true');
select pg_temp.act(6);
-- #170 / R1-F1: an admin's OWN row is judged by the filing-time window like a guard's, so the two own-record probes below carry the server's time (the marker kept is what they pin)
select is(pg_temp.insd(756, pg_temp.e(28), pg_temp.u(6), 'false', pg_temp.at(-48), pg_temp.d(1)), 'ok', 'admin: inserts for a guard it is a login of, marker false');
select is(pg_temp.ins(757, pg_temp.e(21), pg_temp.u(6), 'true',  '2026-02-07'), 'ok', 'admin: inserts for another guard, marker true');
select pg_temp.act(7);
select is(pg_temp.insd(758, pg_temp.e(29), pg_temp.u(7), 'false', pg_temp.at(-47), pg_temp.d(1)), 'ok', 'department_manager: inserts for a guard it is a login of, marker false');
reset role;
-- 753 left e2 an open own Start: close it (a fixture End, triggers off) so the later own-report probe 772 is not the one-open-Start rule's
set local session_replication_role = replica;
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered, filed_on_behalf) values (pg_temp.so(722), pg_temp.e(2), pg_temp.u(2), pg_temp.d(1), 'DS', 'end', pg_temp.at(-57)::timestamptz, 8, false);
set local session_replication_role = origin;
select is(pg_temp.fob(751), true,  'forged insert for another guard, marker omitted -> stored TRUE (derived)');
select is(pg_temp.fob(752), true,  'forged insert for another guard, marker false -> stored TRUE (derived)');
select is(pg_temp.fob(753), false, '... and the SA''s own-employee report is stored FALSE even though it sent true (an own report)');
select is(pg_temp.fob(754), null, 'plain guard filing for another guard, marker omitted -> refused, row absent');
select is(pg_temp.fob(755), null, 'plain guard filing for another guard, sending true -> refused, row absent');
select is(pg_temp.fob(756), false, 'admin tier: the value sent (false) is kept');
select is(pg_temp.fob(757), true,  'admin tier: the value sent (true) is kept');
select is(pg_temp.fob(758), false, 'department_manager (tier without the admin literal): the value sent is kept');
set local role authenticated;
select pg_temp.act(2);
select is(pg_temp.upd(751), 0, 'SA of A: the forged-marker row is NOT session-updatable by its filer (even at its own site)');
select is(pg_temp.del(751), 0, 'SA of A: ... nor deletable, so the right never outlives the site assignment');
select is(pg_temp.upd(752), 0, 'SA of A: same for the insert that sent filed_on_behalf = false');
select is(pg_temp.upd(753), 0, 'R1-B1 deny: SA of A: even its own-employee report is no longer editable through the session (the locked RPCs write)');
select pg_temp.act(10);
select is(pg_temp.upd(754), 0, 'plain guard G2: the refused insert left no row to update');
select is(pg_temp.upd(755), 0, 'plain guard G2: ... also when it sent true');
select is(pg_temp.del(755), 0, 'plain guard G2: ... and nothing to delete');

-- ==== INSERT policy "guard_soundoffs: guard insert" (migration 20261219100000): own report, or staff inside viewer_scope_detachment_ids() ===========
-- ALLOW. Timestamps stay in April 2026, one distinct day per probe.
select pg_temp.act(2);
select is(pg_temp.insd(770, pg_temp.e(21), pg_temp.u(2), null,   '2026-04-01 09:00+00', pg_temp.d(1)), 'ok', 'SA of A: inserts for a guard at A, marker omitted');
select is(pg_temp.insd(771, pg_temp.e(21), pg_temp.u(2), 'true', '2026-04-02 09:00+00', pg_temp.d(1)), 'ok', 'SA of A: inserts for a guard at A, marker true');
select pg_temp.act(3);
-- (the one-store-per-day rule: SA 2 already filed its own Start at A today, so the any-detachment probe is the sa-only user's own row at B)
select is(pg_temp.insd(772, pg_temp.e(3),  pg_temp.u(3), 'true', pg_temp.at(-56), pg_temp.d(2)), 'ok', 'sa-only user of A: own employee row, marker true, at any detachment');
select is(pg_temp.insd(773, pg_temp.e(21), pg_temp.u(3), null,   '2026-04-04 09:00+00', pg_temp.d(1)), 'ok', 'sa-only user at A: inserts for a guard at A');
select pg_temp.act(4);
select is(pg_temp.insd(774, pg_temp.e(31), pg_temp.u(4), 'true', '2026-04-05 09:00+00', pg_temp.d(2)), 'ok', 'head SA of client C1 (no assignment): inserts at a C1 detachment (B)');
select pg_temp.act(14);
select is(pg_temp.insd(775, pg_temp.e(41), pg_temp.u(14), 'true', '2026-04-06 09:00+00', pg_temp.d(3)), 'ok', 'SA whose only scope is a store assignment: inserts at the store''s detachment D');
select pg_temp.act(6);
select is(pg_temp.insd(776, pg_temp.e(31), pg_temp.u(6), null,   '2026-04-07 09:00+00', pg_temp.d(2)), 'ok', 'admin: inserts at any detachment');
select pg_temp.act(7);
select is(pg_temp.insd(777, pg_temp.e(41), pg_temp.u(7), null,   '2026-04-08 09:00+00', pg_temp.d(3)), 'ok', 'department_manager (tier): inserts at any detachment');
select pg_temp.act(9);
select is(pg_temp.insd(778, pg_temp.e(9),  pg_temp.u(9), null,   pg_temp.at(-54), pg_temp.d(1)), 'ok', 'plain guard: its OWN report keeps working, marker omitted');
select is(pg_temp.insd(779, pg_temp.e(51), pg_temp.u(9), null,   pg_temp.at(-53), pg_temp.d(1)), 'ok', 'plain guard: a report for the employee row it is linked to (linked_user_ids) works');
-- DENY (42501)
select pg_temp.act(2);
select is(pg_temp.insd(780, pg_temp.e(31), pg_temp.u(2), 'true',  '2026-04-11 09:00+00', pg_temp.d(2)), '42501', 'SA of A: refused at B for a guard (outside the scope)');
select is(pg_temp.insd(781, pg_temp.e(41), pg_temp.u(2), 'true',  '2026-04-12 09:00+00', pg_temp.d(3)), '42501', 'SA of A: refused at D');
select is(pg_temp.insd(782, pg_temp.e(21), pg_temp.u(2), 'true',  '2026-04-13 09:00+00', null),         '42501', 'SA of A: refused with a NULL detachment');
select is(pg_temp.insd(783, pg_temp.e(31), pg_temp.u(2), 'false', '2026-04-14 09:00+00', pg_temp.d(2)), '42501', 'SA of A: sending filed_on_behalf = false for another guard at B is still refused (the derived marker wins)');
select is(pg_temp.insd(784, pg_temp.e(21), pg_temp.u(3), null,    '2026-04-15 09:00+00', pg_temp.d(1)), '42501', 'submitted_by is not the caller: refused');
select pg_temp.act(5);
select is(pg_temp.insd(785, pg_temp.e(31), pg_temp.u(5), null,    '2026-04-16 09:00+00', pg_temp.d(2)), '42501', 'coverer of B: coverage never widens a write');
select pg_temp.act(8);
select is(pg_temp.insd(786, pg_temp.e(21), pg_temp.u(8), null,    pg_temp.at(-49), pg_temp.d(1)), '42501', 'inactive SA of A: refused');
select pg_temp.act(10);
select is(pg_temp.insd(787, pg_temp.e(21), pg_temp.u(10), null,   pg_temp.at(-48), pg_temp.d(1)), '42501', 'plain guard: refused for another guard at any detachment');
select pg_temp.act(14);
select is(pg_temp.insd(788, pg_temp.e(21), pg_temp.u(14), 'true', '2026-04-19 09:00+00', pg_temp.d(1)), '42501', 'store-assignment-only SA: refused at A (its scope is D only)');
reset role;
set local role anon;
select is(pg_temp.insd(789, pg_temp.e(9), pg_temp.u(9), null,     '2026-04-20 09:00+00', pg_temp.d(1)), '42501', 'anon: refused');
reset role;
-- 772 left e3 an open own Start: close it (a fixture End, triggers off) before the own-report probe 796
set local session_replication_role = replica;
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered, filed_on_behalf) values (pg_temp.so(723), pg_temp.e(3), pg_temp.u(3), pg_temp.d(2), 'DS', 'end', pg_temp.at(-55)::timestamptz, 8, false);
set local session_replication_role = origin;
-- #3224: the own-report probe 796 needs a closed period around the transaction's own Manila date (an own filing must carry the server's time): batch Bx (detachment A)
-- also closes yesterday .. tomorrow. Every earlier staff probe at A carries an explicit 2026 date, so none of them meets it.
insert into public.payroll_periods (period_code, start_date, end_date, batch_id, status)
  values ('PGTAP-OSW-P3', ((now() at time zone 'Asia/Manila')::date - 1), ((now() at time zone 'Asia/Manila')::date + 1), '26300000-0000-4000-8000-0000000b0001', 'closed');
select is((select count(*)::int from public.guard_soundoffs where id between pg_temp.so(780) and pg_temp.so(789)), 0, 'none of the refused inserts left a row');
select is((select count(*)::int from public.guard_soundoffs where id between pg_temp.so(770) and pg_temp.so(779)), 10, 'all ten allowed inserts stored a row');
select is(pg_temp.fob(770), true,  'SA of A for another guard: stored TRUE');
select is(pg_temp.fob(772), false, 'sa-only user of A for its own employee row: stored FALSE');
select ok(not has_function_privilege('anon', 'public.caller_owns_employee(uuid)', 'execute'), 'caller_owns_employee: no EXECUTE for anon');
select ok(has_function_privilege('authenticated', 'public.caller_owns_employee(uuid)', 'execute'), 'caller_owns_employee: EXECUTE for authenticated');
select ok((select p.prosecdef and exists (select 1 from unnest(p.proconfig) c where c = 'search_path=""')
             from pg_proc p where p.oid = 'public.caller_owns_employee(uuid)'::regprocedure), 'caller_owns_employee: SECURITY DEFINER with search_path pinned to empty');
-- #3554: e(2)'s own Start 753 and its fixture End 722 are a closed first stint today; a second own Start the same work date is refused unless replaced, so the first stint goes to Trash before probe 796
update public.guard_soundoffs set deleted_at = now() where id in (pg_temp.so(722), pg_temp.so(753));
set local role authenticated;

-- ==== period-lock backstop (guard_soundoffs_period_backstop_trg): staff-filed Start / Day-off by the row's PHT date; staff-filed End by its work date (#2355 F3) ====
select pg_temp.act(2);
select is(pg_temp.insd(790, pg_temp.e(21), pg_temp.u(2), null,    '2026-03-10 09:00+00', pg_temp.d(1)), 'P0001', 'SA of A: Start inside the closed period is refused (soundoff_period_closed)');
select is(pg_temp.insd(791, pg_temp.e(21), pg_temp.u(2), 'false', '2026-03-10 10:00+00', pg_temp.d(1)), 'P0001', 'SA of A: same with a forged filed_on_behalf = false (the derived marker is read first)');
select is(pg_temp.insd(792, pg_temp.e(21), pg_temp.u(2), 'true',  '2026-03-11 09:00+00', pg_temp.d(1), 'day_off'), 'P0001', 'SA of A: Day-off inside the closed period is refused');
select is(pg_temp.insd(793, pg_temp.e(21), pg_temp.u(2), 'true',  '2026-03-16 09:00+00', pg_temp.d(1)), 'ok', 'SA of A: Start on the first open day (03-16) is allowed');
select is(pg_temp.insd(794, pg_temp.e(21), pg_temp.u(2), 'true',  '2026-02-28 09:00+00', pg_temp.d(1)), 'ok', 'SA of A: Start just before the closed period (02-28) is allowed');
select is(pg_temp.insd(795, pg_temp.e(21), pg_temp.u(2), 'true',  '2026-03-12 09:00+00', pg_temp.d(1), 'end'), 'P0001', 'SA of A: an End leg inside the closed period is refused too (#2355 F3: the backstop checks a staff-filed End)');
select is(pg_temp.insd(796, pg_temp.e(2),  pg_temp.u(2), 'true',  pg_temp.at(-52), pg_temp.d(1)), 'ok', 'SA of A: its OWN report inside a closed period (today, at A) is not staff-filed (marker FALSE)');
select is(pg_temp.insd(797, pg_temp.e(21), pg_temp.u(2), 'true',  '2026-03-15 17:00+00', pg_temp.d(1)), 'ok', 'PHT edge: 03-15 17:00 UTC is 03-16 01:00 PHT -> open, allowed');
select is(pg_temp.insd(798, pg_temp.e(21), pg_temp.u(2), 'true',  '2026-03-15 15:59+00', pg_temp.d(1)), 'P0001', 'PHT edge: 03-15 15:59 UTC is 03-15 23:59 PHT -> closed, refused');
select pg_temp.act(4);
select is(pg_temp.insd(799, pg_temp.e(31), pg_temp.u(4), 'true',  '2026-03-10 09:00+00', pg_temp.d(2)), 'ok', 'head SA at B (no batch): no period, open, allowed on the same dates');
select pg_temp.act(6);
select is(pg_temp.insd(800, pg_temp.e(21), pg_temp.u(6), 'true',  '2026-03-11 09:30+00', pg_temp.d(1)), 'ok', 'admin: Start inside the closed period is allowed (the admin tier is exempt)');
-- control for 796: the period around today at D really is closed (a staff filing there is refused, P0001), so 796 passed because it is an own report
select pg_temp.act(2);
select is(pg_temp.insd(802, pg_temp.e(21), pg_temp.u(2), 'true',  pg_temp.at(-47), pg_temp.d(1)), 'P0001', 'control: a staff Start at A today is refused by the closed period (so 796 is exempt as an own report, not because the period is open)');
reset role;
select is((select array_agg(tgname::text order by tgname) from pg_trigger
            where tgrelid = 'public.guard_soundoffs'::regclass and tgname in ('guard_soundoffs_derive_filed_on_behalf_trg', 'guard_soundoffs_period_backstop_trg')),
          array['guard_soundoffs_derive_filed_on_behalf_trg', 'guard_soundoffs_period_backstop_trg'], 'ordering: the derive trigger sorts (fires) before the backstop');
select is((select count(*)::int from pg_trigger where tgrelid = 'public.guard_soundoffs'::regclass and tgname = 'guard_soundoffs_period_backstop_trg' and tgenabled = 'O' and tgtype & 1 = 1 and tgtype & 2 = 2 and tgtype & 4 = 4), 1,
          'backstop trigger: enabled, BEFORE INSERT, FOR EACH ROW');
select ok(not has_function_privilege('authenticated', 'public.guard_soundoffs_period_backstop()', 'execute')
          and not has_function_privilege('anon', 'public.guard_soundoffs_period_backstop()', 'execute'), 'backstop function: no EXECUTE for authenticated / anon');
set local role authenticated;

-- ==== #3224: an OWN sound-off takes the server's time (guard_soundoffs_filing_time_trg, migration 20270124110100) =============================================
-- Checked: a session caller below the admin tier whose row is NOT derived staff-on-behalf. Window: now() - 60 s <= submitted_at <= now() + 60 s, both inclusive (now() is the
-- transaction start here, so the edges are exact). Exempt (proved above with their old explicit times): admin tier 756 / 757 / 776 / 800, SA on behalf 750 / 751 / 752 / 770 / 771,
-- service role 759 / 760 / 801. FAILS IF a signed-in guard can file their own Start / End with any time through the API (pads DTR hours).
select pg_temp.act(10);
select throws_ok(pg_temp.q(830, pg_temp.e(10), pg_temp.u(10), 'now() - interval ''3 hours'''), '42501', 'soundoff_filing_time_refused', 'guard own Start 3 h early (pads hours): refused with the filing-time message');
select throws_ok(pg_temp.q(831, pg_temp.e(10), pg_temp.u(10), 'now() + interval ''3 hours''', 'end'), '42501', 'soundoff_filing_time_refused', 'guard own End 3 h late: refused');
select throws_ok(pg_temp.q(832, pg_temp.e(10), pg_temp.u(10), 'now() - interval ''3 hours''', 'start', 'true'), '42501', 'soundoff_filing_time_refused', 'guard sending filed_on_behalf = true with an old time: refused (the marker is re-derived to false)');
select throws_ok(pg_temp.q(833, pg_temp.e(10), pg_temp.u(10), 'null'), '42501', 'soundoff_filing_time_refused', 'explicit NULL time: refused by the rule (NOT the column''s 23502)');
select throws_ok(pg_temp.q(834, pg_temp.e(10), pg_temp.u(10), 'now() - interval ''61 seconds'''), '42501', 'soundoff_filing_time_refused', 'edge: now() - 61 s refused');
select throws_ok(pg_temp.q(835, pg_temp.e(10), pg_temp.u(10), 'now() + interval ''61 seconds'''), '42501', 'soundoff_filing_time_refused', 'edge: now() + 61 s refused');
-- D2 (owner 2026-12-07): own filings are never backfills; the marker rule answers before the time rule, so the SAME refusal holds in-window and with a past noon
select pg_temp.act(2);
select throws_ok(pg_temp.q(836, pg_temp.e(2), pg_temp.u(2), '''2026-03-20 04:00+00''', 'start', 'true', pg_temp.d(1), 'edit_reason_code', '''forgot'''), '42501', 'soundoff_self_backfill_refused', 'D2: a non-admin SA backfilling a guard record THEY own (past noon + reason code) is refused');
select throws_ok(pg_temp.q(837, pg_temp.e(2), pg_temp.u(2), 'now()', 'start', 'true', pg_temp.d(1), 'edit_reason_code', '''forgot'''), '42501', 'soundoff_self_backfill_refused', 'D2: the same with an IN-WINDOW time (the marker rule, apart from the time rule)');
select pg_temp.act(10);
select throws_ok(pg_temp.q(838, pg_temp.e(10), pg_temp.u(10), 'now()', 'start', 'false', pg_temp.d(1), 'edit_reason_code', '''forgot'''), '42501', 'soundoff_self_backfill_refused', 'a plain guard sending a reason code on its own filing: refused');
select is((select count(*)::int from public.guard_soundoffs where id between pg_temp.so(830) and pg_temp.so(839)), 0, 'none of the refused own filings left a row');
-- ALLOW: the app's stamp, no time at all, and both inclusive edges (the stored instant is the one sent)
select pg_temp.act(1);
select lives_ok(pg_temp.q(840, pg_temp.e(1), pg_temp.u(1), 'now()'), 'allow: own Start at now() (the app''s own stamp)');
select pg_temp.act(14);
select lives_ok($$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, filed_on_behalf) values ('$$ || pg_temp.so(841) || $$', '$$ || pg_temp.e(14) || $$', '$$ || pg_temp.u(14) || $$', '$$ || pg_temp.d(1) || $$', 'DS', 'start', false) $$, 'allow: own Start with no time at all (the column default fills it)');
select pg_temp.act(10);
select lives_ok(pg_temp.q(842, pg_temp.e(10), pg_temp.u(10), 'now() - interval ''60 seconds'''), 'allow: edge now() - 60 s (inclusive)');
select pg_temp.act(13);
select lives_ok(pg_temp.q(843, pg_temp.e(13), pg_temp.u(13), 'now() + interval ''60 seconds'''), 'allow: edge now() + 60 s (inclusive)');
reset role;
select is((select submitted_at from public.guard_soundoffs where id = pg_temp.so(840)), now(), 'allow: the stamp sent as now() is stored as sent');
select is((select submitted_at from public.guard_soundoffs where id = pg_temp.so(841)), now(), 'allow: an omitted time is stored as the database clock');
select is((select submitted_at from public.guard_soundoffs where id = pg_temp.so(842)), now() - interval '60 seconds', 'allow: the -60 s edge is stored as sent');
select is((select submitted_at from public.guard_soundoffs where id = pg_temp.so(843)), now() + interval '60 seconds', 'allow: the +60 s edge is stored as sent');
set local role authenticated;
-- staff filing FOR a guard keeps an explicit past time (a past noon in an open period): FAILS IF the rule hits the on-behalf backfill staff still use
select pg_temp.act(2);
select lives_ok(pg_temp.q(844, pg_temp.e(21), pg_temp.u(2), '''2026-03-20 04:00+00''', 'start', 'true', pg_temp.d(1), 'edit_reason_code', '''forgot'''), 'allow: SA on behalf for a guard at its site with a past noon (open period) and a reason code');
select is((select submitted_at from public.guard_soundoffs where id = pg_temp.so(844)), '2026-03-20 04:00+00'::timestamptz, 'allow: it lands with exactly that time');
-- one statement with an in-window row and an out-of-window row rolls back whole: FAILS IF a second row can ride in on the first row's valid time
select pg_temp.act(5);
select throws_ok($$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, filed_on_behalf) values
    ('$$ || pg_temp.so(845) || $$', '$$ || pg_temp.e(5) || $$', '$$ || pg_temp.u(5) || $$', '$$ || pg_temp.d(1) || $$', 'DS', 'start', now(), false),
    ('$$ || pg_temp.so(846) || $$', '$$ || pg_temp.e(5) || $$', '$$ || pg_temp.u(5) || $$', '$$ || pg_temp.d(1) || $$', 'DS', 'start', now() - interval '3 hours', false) $$,
  '42501', 'soundoff_filing_time_refused', 'a mixed multi-row insert (one in-window row, one 3 h early) is refused');
select is((select count(*)::int from public.guard_soundoffs where id in (pg_temp.so(845), pg_temp.so(846))), 0, '... and neither row landed');
-- the trigger: enabled, BEFORE INSERT row, fires after the derive trigger and before the hours bound; closed to sessions
select is((select count(*)::int from pg_trigger where tgrelid = 'public.guard_soundoffs'::regclass and tgname = 'guard_soundoffs_filing_time_trg' and tgenabled = 'O' and tgtype & 1 = 1 and tgtype & 2 = 2 and tgtype & 4 = 4), 1, 'filing-time trigger: enabled, BEFORE INSERT, FOR EACH ROW');
select ok(('guard_soundoffs_derive_filed_on_behalf_trg' collate "C") < 'guard_soundoffs_filing_time_trg' and ('guard_soundoffs_filing_time_trg' collate "C") < 'guard_soundoffs_hours_bound_trg', 'filing-time trigger sorts after the derive trigger and before the hours bound');
select ok(not has_function_privilege('authenticated', 'public.guard_soundoffs_filing_time()', 'execute') and not has_function_privilege('anon', 'public.guard_soundoffs_filing_time()', 'execute'), 'filing-time function: no EXECUTE for authenticated / anon');
reset role;
set local role authenticated;

-- ==== R1-F1: re-pointing guard_id on an own report re-derives the marker =========================================================
select pg_temp.act(2);
select is(pg_temp.st($$ update public.guard_soundoffs set guard_id = '$$ || pg_temp.e(21) || $$' where id = '$$ || pg_temp.so(707) || $$' $$), 'ok',
          'R1-B1 deny: SA of A: re-pointing its own report matches no row (no session UPDATE policy)');
select is(pg_temp.st($$ update public.guard_soundoffs set guard_id = '$$ || pg_temp.e(21) || $$', filed_on_behalf = false where id = '$$ || pg_temp.so(707) || $$' $$), 'ok',
          'R1-B1 deny: SA of A: re-pointing with filed_on_behalf = false matches no row either');
select is((select guard_id from public.guard_soundoffs where id = pg_temp.so(707)), pg_temp.e(2), 'the own report still belongs to its own employee row');
select pg_temp.act(9);
select is(pg_temp.st($$ update public.guard_soundoffs set guard_id = '$$ || pg_temp.e(21) || $$' where id = '$$ || pg_temp.so(701) || $$' $$), 'ok',
          'R1-B1 deny: plain guard: re-pointing its own report matches no row (no session UPDATE policy)');
select is((select guard_id from public.guard_soundoffs where id = pg_temp.so(701)), pg_temp.e(9), 'plain guard: the report still belongs to its own employee row');
select is(pg_temp.st($$ update public.guard_soundoffs set guard_id = '$$ || pg_temp.e(51) || $$' where id = '$$ || pg_temp.so(701) || $$' $$), 'ok',
          'plain guard: re-pointing to the linked-alias employee row it owns is allowed');
select is((select filed_on_behalf from public.guard_soundoffs where id = pg_temp.so(701)), false, 'plain guard: the marker stays FALSE after the own re-point');
select is(pg_temp.upd(701), 0, 'R1-B1 deny (no session UPDATE / DELETE policy, only the locked RPCs write): plain guard: and keeps the right to edit it');
select pg_temp.act(10);
select is(pg_temp.upd(703), 0, 'R1-B1 deny (no session UPDATE / DELETE policy, only the locked RPCs write): plain guard G2: a LEGACY row filed for another guard stays editable (a non-guard_id column)');
select is(pg_temp.st($$ update public.guard_soundoffs set guard_id = guard_id where id = '$$ || pg_temp.so(703) || $$' $$), 'ok',
          'plain guard G2: a no-op SET guard_id on that legacy row is not a re-point');
select pg_temp.act(6);
select is(pg_temp.st($$ update public.guard_soundoffs set guard_id = '$$ || pg_temp.e(21) || $$' where id = '$$ || pg_temp.so(709) || $$' $$), 'ok',
          'admin: may re-point a report to another guard');

-- the service role (no auth.uid()) keeps the value it sends
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(pg_temp.st($$ update public.guard_soundoffs set guard_id = '$$ || pg_temp.e(22) || $$' where id = '$$ || pg_temp.so(703) || $$' $$), 'ok',
          'service role: may re-point a report (no auth.uid())');
select is(pg_temp.insd(801, pg_temp.e(21), pg_temp.u(2), 'true', '2026-03-10 11:00+00', pg_temp.d(1)), 'ok', 'service role: Start inside the closed period is not touched by the backstop');
select is(pg_temp.ins(759, pg_temp.e(2), pg_temp.u(2), 'false', '2026-02-09'), 'ok', 'service role: inserts with marker false (for the submitter''s own employee row)');
select is(pg_temp.ins(760, pg_temp.e(21), pg_temp.u(2), 'true',  '2026-02-10'), 'ok', 'service role: inserts with marker true');
reset role;
select is(pg_temp.fob(759), false, 'service role: marker false is kept (not derived)');
select is(pg_temp.fob(760), true,  'service role: marker true is kept');

-- the trigger function: definer, pinned search_path, not callable by sessions; the trigger is enabled
select ok((select p.prosecdef and exists (select 1 from unnest(p.proconfig) c where c like 'search_path=%')
             from pg_proc p where p.oid = 'public.guard_soundoffs_derive_filed_on_behalf()'::regprocedure), 'derive trigger function: SECURITY DEFINER with a pinned search_path');
select ok(not has_function_privilege('authenticated', 'public.guard_soundoffs_derive_filed_on_behalf()', 'execute')
          and not has_function_privilege('anon', 'public.guard_soundoffs_derive_filed_on_behalf()', 'execute'), 'derive trigger function: no EXECUTE for authenticated / anon');
select is((select count(*)::int from pg_trigger where tgrelid = 'public.guard_soundoffs'::regclass and tgname = 'guard_soundoffs_derive_filed_on_behalf_trg' and tgenabled = 'O'), 1,
          'derive trigger is enabled on guard_soundoffs');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'guard_soundoffs' and cmd in ('UPDATE', 'DELETE', 'ALL')), 0, 'R1-B1: guard_soundoffs has NO session UPDATE / DELETE policy (migration 20261223100100): the locked RPCs are the only writers');
select ok((select count(*) filter (where cmd = 'SELECT') >= 1 and count(*) filter (where cmd = 'INSERT') >= 1 from pg_policies where schemaname = 'public' and tablename = 'guard_soundoffs'),
          'R1-B1 allow: the SELECT and INSERT policies stay (reads and own / staff filing are untouched; the service-role writers are covered by the service-role assertions above)');

-- ==== 7th-Day Duty legacy closure (migration 20270221100300_seven_day_duty_legacy_closure.sql) ============================================
-- What each assertion catches (the production failure):
--   never activated   the closure bites before the feature is switched on (the SA loses today's justification path with nothing to replace it)
--   active            an SA (who also holds supervisor), a DC or an admin keeps approving / justifying a post-floor 7th-day row through the old path, so the same day is decided twice
--   forged hint       a caller-sent client kind steering which client the database thinks a row belongs to (closing too much for another client, or too little for the two)
--   floor crossing    a streak that crosses the floor is judged as a whole (pre-floor days wrongly closed, or post-floor days left open)
--   for_discipline / late_start   the closure swallowing actions and kinds the plan leaves alone
--   paused / resumed  a pause reopening self-approval (the plan's four-state case: never activated -> active -> paused -> resumed)
-- Fixtures: guard 61 at A (client C1, renamed 'McDonalds' here) on duty 2026-04-01..04-09, so the seven_day rows 04-07 / 04-08 / 04-09 cross a floor of 2026-04-08; guard 62 at D (client C2,
-- not one of the two clients) on duty 2026-04-10..04-16. No seven_day_duties row exists anywhere: the closure reads only the control row and the stored detachment.
create function pg_temp.rdah(p_key text, p_det uuid, p_date date, p_guard uuid, p_hint text, p_type text default 'reason', p_reason text default 'because')
returns text language plpgsql as $$
begin perform public.record_deviation_action(p_key, p_det, p_date, p_guard, p_hint, p_type, p_reason); return 'ok';
exception when others then return sqlstate; end $$;
-- the seven_day row of guard n on a day (typed key: the reader's own key shape seven_day:<guard>:<date>); hint = the client kind the caller claims
create function pg_temp.sd(p_det int, p_guard int, p_day text, p_type text default 'reason', p_hint text default 'mcdonalds') returns text language sql as $$
  select pg_temp.rdah('seven_day:' || pg_temp.e(p_guard) || ':' || p_day, pg_temp.d(p_det), p_day::date, pg_temp.e(p_guard), p_hint, p_type, case when p_type = 'for_discipline' then null else 'because' end) $$;
create function pg_temp.wn(p_type text default 'reason') returns text language sql as $$
  select pg_temp.rdah(pg_temp.evk(1, 'warning:duty:' || pg_temp.e(25) || '%'), pg_temp.d(1), pg_temp.evd(1, 'warning:duty:' || pg_temp.e(25) || '%'), pg_temp.e(25), 'mcdonalds', p_type,
                      case when p_type = 'for_discipline' then null else 'because' end) $$;
grant execute on function pg_temp.rdah(text, uuid, date, uuid, text, text, text), pg_temp.sd(int, int, text, text, text), pg_temp.wn(text) to public;

insert into public.employees (id, employee_type, full_name, guard_code) values (pg_temp.e(61), 'guard', 'OSW Guard 61', 'OSW-61'), (pg_temp.e(62), 'guard', 'OSW Guard 62', 'OSW-62');
set local session_replication_role = replica;
insert into public.dtr_entries (guard_id, work_date, status, detachment_id, shift, time_in, time_out)
select pg_temp.e(61), d::date, 'present', pg_temp.d(1), 'DS', d + time '00:00', d + time '09:00' from generate_series('2026-04-01'::date, '2026-04-09'::date, interval '1 day') d;
insert into public.dtr_entries (guard_id, work_date, status, detachment_id, shift, time_in, time_out)
select pg_temp.e(62), d::date, 'present', pg_temp.d(3), 'DS', d + time '00:00', d + time '09:00' from generate_series('2026-04-10'::date, '2026-04-16'::date, interval '1 day') d;
set local session_replication_role = origin;
refresh materialized view public.v_dtr_consecutive_streaks;
update public.clients set name = 'McDonalds' where id = '26300000-0000-4000-8000-0000000c0001';
set local role authenticated;
select pg_temp.act(6);
insert into pg_temp.ev (row_key, guard_id, detachment_id, row_date, category, kind, row_uid)
select r.row_key, r.guard_id, r.detachment_id, r.row_date, r.category, r.kind, r.row_uid
  from public.non_compliance_rows(array[pg_temp.d(1), pg_temp.d(3)], '2026-04-01', '2026-04-30', 'mcdonalds') r where r.kind = 'seven_day';
reset role;
select is((select string_agg(row_date::text, ',' order by row_date) from pg_temp.ev where kind = 'seven_day' and guard_id = pg_temp.e(61)), '2026-04-07,2026-04-08,2026-04-09',
          'closure fixture: the 9-day streak of guard 61 gives one seven_day row per day from day 7');
select is((select string_agg(row_date::text, ',' order by row_date) from pg_temp.ev where kind = 'seven_day' and guard_id = pg_temp.e(62)), '2026-04-16', 'closure fixture: the 7-day streak of guard 62 at D gives one row');
select is((select count(*)::int from public.seven_day_duties), 0, 'closure fixture: no seven_day_duties row exists (the closure never needs one)');
select is((select active::text || '/' || coalesce(floor::text, '-') || '/' || paused::text from public.seven_day_status()), 'false/-/false', 'closure fixture: the feature starts never activated');

-- never activated: unchanged (the same calls are refused below once active)
set local role authenticated;
select pg_temp.act(2);
select is(pg_temp.sd(1, 61, '2026-04-08', 'approved'), '42501', 'never activated: SA of A cannot approve a seven_day row (admin tier only)');
select pg_temp.act(6);
select is(pg_temp.sd(1, 61, '2026-04-08', 'approved'), 'ok', 'never activated: an admin approves a seven_day row (today''s behaviour, unchanged)');
select pg_temp.act(2);
select is(pg_temp.sd(1, 61, '2026-04-09', 'reason'),   'ok', 'never activated: SA of A justifies a seven_day row (unchanged)');
reset role;

-- activate with a floor in the middle of guard 61's streak (a DEFINER-free superuser write, as the activation function would do)
update public.seven_day_control set activated_at = now(), floor = '2026-04-08' where id;
select is((select active::text || '/' || floor::text || '/' || paused::text from public.seven_day_status()), 'true/2026-04-08/false', 'closure fixture: activated with floor 2026-04-08');

set local role authenticated;
-- the legacy approvers of a post-floor row
select pg_temp.act(2);
select is(pg_temp.sd(1, 61, '2026-04-08', 'approved'), '42501', 'active: SA of A (sa + supervisor) approving a post-floor seven_day row -> 42501');
select is(pg_temp.sd(1, 61, '2026-04-08', 'reason'),   '42501', 'active: SA of A justifying a post-floor seven_day row -> 42501');
select pg_temp.act(1);
select is(pg_temp.sd(1, 61, '2026-04-08', 'approved'), '42501', 'active: DC of A (supervisor) approving a post-floor seven_day row -> 42501');
select pg_temp.act(6);
select is(pg_temp.sd(1, 61, '2026-04-08', 'approved'), '42501', 'active: admin approving a post-floor seven_day row -> 42501 (the closure is not a role rule)');
select is(pg_temp.sd(1, 61, '2026-04-09', 'reason'),   '42501', 'active: admin justifying a post-floor seven_day row -> 42501');
-- a forged client hint (as the authorized admin, so the post-floor closure itself is what refuses)
select pg_temp.act(6);
select is(pg_temp.sd(1, 61, '2026-04-08', 'approved', 'planet-sports'), '42501', 'forged hint planet-sports for a McDonalds row: still refused');
select is(pg_temp.sd(1, 61, '2026-04-08', 'approved', null),            '42501', 'forged hint null: still refused');
select is(pg_temp.sd(1, 61, '2026-04-08', 'approved', 'not-a-client'),  '42501', 'forged hint of an unknown client: still refused');
select pg_temp.act(6);
select is(pg_temp.sd(3, 62, '2026-04-16', 'approved', 'mcdonalds'), 'ok', 'a post-floor row at a client that is neither McDonalds nor Planet Sports stays open, whatever hint the caller sends');
select is(pg_temp.sd(3, 62, '2026-04-16', 'reason', 'planet-sports'), 'ok', '... and so does a justification with a Planet Sports hint (the database decides the client)');
-- pre-floor and the streak that crosses the floor: each day by its own work date
select pg_temp.act(6);
select is(pg_temp.sd(1, 61, '2026-04-07', 'approved'), 'ok',    'floor-crossing streak: the pre-floor day (04-07) can still be approved (by an admin)');
select pg_temp.act(2);
select is(pg_temp.sd(1, 61, '2026-04-07', 'reason'),   'ok',    'floor-crossing streak: the pre-floor day can still be justified');
select pg_temp.act(6);
select is(pg_temp.sd(1, 61, '2026-04-08', 'approved'), '42501', 'floor-crossing streak: the day ON the floor (04-08) is refused');
select is(pg_temp.sd(1, 61, '2026-04-09', 'approved'), '42501', 'floor-crossing streak: the post-floor day (04-09) is refused');
select is(pg_temp.sd(1, 24, '2026-03-07', 'approved'), 'ok',    'pre-floor: an older seven_day row (03-07) works');
select pg_temp.act(2);
-- actions and kinds that stay open
select is(pg_temp.sd(1, 61, '2026-04-08', 'for_discipline'), 'ok', 'active: for_discipline on a post-floor seven_day row still works');
select pg_temp.act(6);
select is(pg_temp.sd(1, 61, '2026-04-09', 'for_discipline'), 'ok', 'active: admin for_discipline on a post-floor seven_day row still works');
select pg_temp.act(6);
select is(pg_temp.try(1, 'late_start:' || pg_temp.e(21) || '%', 'approved'), 'ok', 'active: late_start approved (by an admin) still works');
select pg_temp.act(2);
select is(pg_temp.try(1, 'late_start:' || pg_temp.e(21) || '%'),             'ok', 'active: late_start reason still works');
select is(pg_temp.try(1, 'late_start:' || pg_temp.e(21) || '%', 'for_discipline', null), 'ok', 'active: late_start for_discipline still works');
select pg_temp.act(6);
select is(pg_temp.try(1, 'two_off:%', 'approved'), 'ok', 'active: another attendance kind (two_off) approved (by an admin) still works');
select pg_temp.act(2);
-- warning:duty keys are closed for every action
select is(pg_temp.wn('reason'),         '42501', 'active: a duty warning cannot be justified through the old path');
select is(pg_temp.wn('approved'),       '42501', 'active: a duty warning cannot be approved through the old path');
select is(pg_temp.wn('for_discipline'), '42501', 'active: every warning:duty key is refused, for_discipline too');
select pg_temp.act(6);
select is(pg_temp.wn('approved'),       '42501', 'active: admin approving a duty warning -> 42501');
-- the closure comes after the existing gates: a caller who could not act anyway still gets the same code, a missing row is still P0002
select pg_temp.act(9);
select is(pg_temp.sd(1, 61, '2026-04-08', 'reason'), '42501', 'active: a plain guard is refused as before');
select pg_temp.act(6);
select is(pg_temp.rdah('seven_day:' || pg_temp.e(61) || ':2026-04-20', pg_temp.d(1), '2026-04-20', pg_temp.e(61), 'mcdonalds', 'approved', 'because'), 'P0002', 'active: a seven_day row that does not exist is still P0002 for an admin (identity before the closure)');
reset role;

-- the refusals wrote nothing; only the two pre-activation rows and the allowed ones exist
select is((select count(*)::int from public.deviation_actions where deviation_key in ('seven_day:' || pg_temp.e(61) || ':2026-04-08', 'seven_day:' || pg_temp.e(61) || ':2026-04-09')
                                                                    and action_type in ('approved', 'reason')), 2,
          'only the two pre-activation approvals / reasons exist for the post-floor days: every refused call wrote nothing');
select is((select count(*)::int from public.deviation_actions where deviation_key like 'warning:duty:%' and deviation_category = 'warning' and guard_id is not null), 4,
          'no warning:duty action was written after activation (still the 4 rows of the pre-activation calls)');

-- paused: the closure stays (only activated_at is read)
update public.seven_day_control set reconcile_paused = true where id;
select is((select active::text || '/' || paused::text from public.seven_day_status()), 'true/true', 'closure fixture: reconcile paused');
set local role authenticated;
select pg_temp.act(6);
select is(pg_temp.sd(1, 61, '2026-04-08', 'approved'), '42501', 'paused: an admin approving a post-floor seven_day row is STILL refused (a pause never reopens the legacy path)');
select is(pg_temp.sd(1, 61, '2026-04-07', 'approved'), 'ok',    'paused: the pre-floor day is still open');
select pg_temp.act(2);
select is(pg_temp.sd(1, 61, '2026-04-09', 'reason'),   '42501', 'paused: justifying a post-floor row is still refused');
select is(pg_temp.wn('reason'),                         '42501', 'paused: a duty warning is still refused');
reset role;
-- resumed
update public.seven_day_control set reconcile_paused = false where id;
set local role authenticated;
select pg_temp.act(6);
select is(pg_temp.sd(1, 61, '2026-04-08', 'approved'), '42501', 'resumed: an admin approving a post-floor seven_day row is still refused');
select is(pg_temp.wn('approved'),                       '42501', 'resumed: an admin approving a duty warning is still refused');
select pg_temp.act(2);
select is(pg_temp.sd(1, 61, '2026-04-07', 'reason'),   'ok',    'resumed: the pre-floor day is still open');
reset role;

-- the function keeps its signature, SET and grants (h28 / h33): replaced in place, not recreated
select is((select p.prosecdef::text || '/' || p.provolatile::text || '/' || array_to_string(p.proconfig, ',') from pg_proc p where p.oid = 'public.record_deviation_action(text, uuid, date, uuid, text, text, text)'::regprocedure),
          'true/v/search_path=""', 'record_deviation_action after the closure: SECURITY DEFINER, VOLATILE, search_path still pinned empty');
select is((select coalesce(string_agg(r.rolname, ',' order by r.rolname), '') from pg_proc p, aclexplode(p.proacl) a join pg_roles r on r.oid = a.grantee
            where p.oid = 'public.record_deviation_action(text, uuid, date, uuid, text, text, text)'::regprocedure and a.privilege_type = 'EXECUTE' and a.grantee <> p.proowner),
          'authenticated,service_role', 'record_deviation_action after the closure: EXECUTE for exactly authenticated + service_role besides the owner (no PUBLIC, no anon)');
select is((select count(*)::int from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.record_deviation_action(text, uuid, date, uuid, text, text, text)'::regprocedure and a.grantee = 0),
          0, 'record_deviation_action after the closure: no PUBLIC grant');

select * from finish();
rollback;
