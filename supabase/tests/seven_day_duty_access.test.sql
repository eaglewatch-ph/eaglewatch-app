-- Proof for the 7th-Day Duty tables, control state, grants and read policies (migration 20270221100000_seven_day_duty_tables.sql), executed as the REAL
-- session roles (`set local role` + request.jwt.claims). Run by `supabase test db`. Everything rolls back; synthetic fixtures only (.invalid addresses, fixed UUIDs).
--
-- What each block catches (the production failure):
--   MATRIX     seven_day_caller_can() = the authorization matrix. A restricted / unclassified admin who also holds `sa` + own-site scope would act through the
--              operational role; a view-only admin would decide; a supervisor-only login would submit; coverage would grant a write.
--   READS      the SELECT policies. A day, link, submission, decision, event or advance request leaking to the former site's SA, to a login without the section, to an
--              inactive account, or an `repeat` event leaking to a non-admin. The superseded-link rule: the new site's SA must not read the old site's reasons.
--   GRANTS     no session INSERT/UPDATE/DELETE/TRUNCATE, no sequence privilege, nothing for anon, the control table unreachable, every routine explicitly closed or opened.
--   TRIGGERS   control activation immutable; links only take decision_id / superseded_* once; submissions, decisions and events never change.
--   CHECKS     reason / note lengths, the one-live-link and one-open-advance indexes, the repeat / overdue event dedup indexes.
--
-- Users: 1 SA of A (sa+supervisor) · 2 SA of B · 3 supervisor-only of A · 4 coverer of A on 01-10..01-12 (supervisor, no own site) · 5 admin (full) · 6 admin read-restricted on
--        reports-sa (still holds the edit right) · 7 admin view-only (write-restricted) · 8 unclassified admin · 9 read-restricted admin who also holds sa+supervisor and
--        is assigned to A · 10 inactive SA of A · 11 guard · 12 department_manager (tier without the literal admin).
-- Sites: A, B (McDonalds), P (Planet Sports). Duties: 01 A 01-10 · 02 B 01-10 · 03 P 01-10 · 04 A 01-20.
begin;
create extension if not exists pgtap with schema extensions;
select plan(130);

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('27100000-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.e(n int) returns uuid language sql immutable as $$ select ('27100000-0000-4000-8000-0000000b' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.d(n int) returns uuid language sql immutable as $$ select ('27100000-0000-4000-8000-0000000d' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.duty(n int) returns uuid language sql immutable as $$ select ('27100000-0000-4000-8000-000000dd' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.sub(n int) returns uuid language sql immutable as $$ select ('27100000-0000-4000-8000-000000ee' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.dec(n int) returns uuid language sql immutable as $$ select ('27100000-0000-4000-8000-000000cc' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.adv(n int) returns uuid language sql immutable as $$ select ('27100000-0000-4000-8000-000000aa' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.act(n int) returns void language plpgsql as $$
begin perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(n), 'role', 'authenticated')::text, true); end $$;
create function pg_temp.st(p_sql text) returns text language plpgsql as $$ begin execute p_sql; return 'ok'; exception when others then return sqlstate; end $$;
-- what the current role can read, as short tags
create function pg_temp.vd() returns text language sql stable as $$ select coalesce(string_agg(right(id::text, 2), ',' order by id), '') from public.seven_day_duties $$;
create function pg_temp.vl() returns text language sql stable as $$
  select coalesce(string_agg(right(duty_id::text, 2) || case when superseded_at is null then 'L' else 'S' end, ',' order by duty_id, id), '') from public.seven_day_duty_links $$;
create function pg_temp.vs() returns text language sql stable as $$ select coalesce(string_agg(right(id::text, 2), ',' order by id), '') from public.seven_day_submissions $$;
create function pg_temp.vc() returns text language sql stable as $$ select coalesce(string_agg(right(id::text, 2), ',' order by id), '') from public.seven_day_decisions $$;
create function pg_temp.va() returns text language sql stable as $$ select coalesce(string_agg(right(id::text, 2), ',' order by id), '') from public.seven_day_advance_requests $$;
create function pg_temp.ve() returns text language sql stable as $$
  select coalesce(string_agg(event || ':' || coalesce(right(duty_id::text, 2), right(advance_request_id::text, 2), 'g'), ',' order by id), '') from public.seven_day_events $$;
-- caller_can for the claims already set
create function pg_temp.cc(p_action text, p_det int, p_date date, p_kind text default 'mcdonalds') returns boolean language sql stable as $$
  select public.seven_day_caller_can(p_action, pg_temp.d(p_det), p_date, p_kind) $$;
grant execute on function pg_temp.u(int), pg_temp.e(int), pg_temp.d(int), pg_temp.duty(int), pg_temp.sub(int), pg_temp.dec(int), pg_temp.adv(int), pg_temp.act(int), pg_temp.st(text),
  pg_temp.vd(), pg_temp.vl(), pg_temp.vs(), pg_temp.vc(), pg_temp.va(), pg_temp.ve(), pg_temp.cc(text, int, date, text) to public;

-- ---- fixtures, as the privileged connection -----------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role)
select pg_temp.u(n), 'pgtap-sdd-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 12) n;
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['sa','supervisor'], status = 'active' where id in (pg_temp.u(1), pg_temp.u(2));
update public.profiles set roles = array['supervisor'],      status = 'active' where id in (pg_temp.u(3), pg_temp.u(4));
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['deployment']   where id = pg_temp.u(5);
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['materials']     where id = pg_temp.u(6);
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['operations']     where id = pg_temp.u(7);
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = '{}'                where id = pg_temp.u(8);
update public.profiles set roles = array['admin','sa','supervisor'], status = 'active', admin_classifications = array['materials'] where id = pg_temp.u(9);
update public.profiles set roles = array['sa','supervisor'], status = 'inactive' where id = pg_temp.u(10);
update public.profiles set roles = array['guard'], status = 'active' where id = pg_temp.u(11);
update public.profiles set roles = array['department_manager'], status = 'active' where id = pg_temp.u(12);
delete from public.admin_section_restrictions where section_key = 'reports-sa' and classification in ('deployment', 'materials', 'operations');
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values
  ('materials', 'reports-sa', 'read'), ('operations', 'reports-sa', 'write');

insert into public.clients (id, name) values
  ('27100000-0000-4000-8000-0000000c0001', 'McDonalds'), ('27100000-0000-4000-8000-0000000c0002', 'Planet Sports');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  (pg_temp.d(1), 'pgTAP SDD A', 'NCR', 'Pgtap City', '27100000-0000-4000-8000-0000000c0001', '2025-01-01'),
  (pg_temp.d(2), 'pgTAP SDD B', 'NCR', 'Pgtap City', '27100000-0000-4000-8000-0000000c0001', '2025-01-01'),
  (pg_temp.d(3), 'pgTAP SDD P', 'NCR', 'Pgtap City', '27100000-0000-4000-8000-0000000c0002', '2025-01-01');
insert into public.employees (id, employee_type, status, user_id, linked_user_ids)
select pg_temp.e(n), case when n in (1, 2) then 'sa' when n = 11 then 'guard' else 'supervisor' end, 'on_duty', pg_temp.u(n), '{}'::uuid[]
  from generate_series(1, 12) n where n not in (5, 6, 7, 8, 12);
insert into public.employees (id, employee_type, status, linked_user_ids) values (pg_temp.e(21), 'guard', 'on_duty', '{}'), (pg_temp.e(22), 'guard', 'on_duty', '{}');
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  (pg_temp.d(1), pg_temp.e(1), 'Security Assistant'), (pg_temp.d(2), pg_temp.e(2), 'Security Assistant'),
  (pg_temp.d(1), pg_temp.e(3), 'Detachment Commander'), (pg_temp.d(1), pg_temp.e(9), 'Detachment Commander'), (pg_temp.d(1), pg_temp.e(10), 'Detachment Commander');
insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until, revoked_at) values
  (pg_temp.d(1), pg_temp.e(4), '2027-01-10', '2027-01-12', null);

-- submissions: 00 on d1's OLD link (site B at the time) · 01 on d1 + d4 · 02 on d2 · 03 on d2's old link (site A at the time) · 04 on d3 · 05 advance A · 06 advance B
insert into public.seven_day_submissions (id, reason_preset, reason_text, submitted_by_login, submitted_by_employee, submitted_by_employee_set, on_behalf, advance_request_id) values
  (pg_temp.sub(0), 'no_reliever', 'old reason from the former site', pg_temp.u(2), pg_temp.e(2), array[pg_temp.e(2)], false, null),
  (pg_temp.sub(1), 'emergency',   'reason for the current site A',   pg_temp.u(1), pg_temp.e(1), array[pg_temp.e(1)], false, null),
  (pg_temp.sub(2), 'emergency',   'reason for the current site B',   pg_temp.u(2), pg_temp.e(2), array[pg_temp.e(2)], false, null),
  (pg_temp.sub(3), 'no_reliever', 'old reason from the former site', pg_temp.u(1), pg_temp.e(1), array[pg_temp.e(1)], false, null),
  (pg_temp.sub(4), 'emergency',   'reason for the planet site',      pg_temp.u(1), pg_temp.e(1), array[pg_temp.e(1)], false, null),
  (pg_temp.sub(5), 'client_request', 'advance reason for site A',    pg_temp.u(1), pg_temp.e(1), array[pg_temp.e(1)], false, pg_temp.adv(1)),
  (pg_temp.sub(6), 'client_request', 'advance reason for site B',    pg_temp.u(2), pg_temp.e(2), array[pg_temp.e(2)], false, pg_temp.adv(2));
insert into public.seven_day_decisions (id, submission_id, outcome, note, decided_by_login, decided_by_employee, decided_by_employee_set) values
  (pg_temp.dec(0), pg_temp.sub(0), 'returned', 'returned at the former site', pg_temp.u(5), null, '{}'),
  (pg_temp.dec(1), pg_temp.sub(1), 'approved', null,                          pg_temp.u(5), null, '{}');
insert into public.seven_day_duties (id, guard_id, work_date, detachment_id, client_kind, shift, streak_start, streak_bounded, day_number, status, pending_since, current_submission_id, current_decision_id) values
  (pg_temp.duty(1), pg_temp.e(21), '2027-01-10', pg_temp.d(1), 'mcdonalds',    'DS', '2027-01-04', true, 7, 'approved',     null,  pg_temp.sub(1), pg_temp.dec(1)),
  (pg_temp.duty(2), pg_temp.e(22), '2027-01-10', pg_temp.d(2), 'mcdonalds',    'DS', '2027-01-04', true, 7, 'for_approval', null,  pg_temp.sub(2), null),
  (pg_temp.duty(3), pg_temp.e(21), '2027-01-11', pg_temp.d(3), 'planet-sports','NS', '2027-01-05', true, 7, 'pending_sa',   now(), null,            null),
  (pg_temp.duty(4), pg_temp.e(21), '2027-01-20', pg_temp.d(1), 'mcdonalds',    'DS', '2027-01-14', true, 7, 'for_approval', null,  pg_temp.sub(1), null);
-- d1: old (superseded) link at site B, live link at A (carrying the approval). d2: old link at site A, live link at B. d3 live. d4 live (same submission as d1's).
insert into public.seven_day_duty_links (duty_id, submission_id, decision_id, work_date, detachment_id_snapshot, detachment_name_snapshot, client_kind_snapshot, day_number_snapshot, streak_start_snapshot, shift_snapshot, superseded_at, superseded_reason) values
  (pg_temp.duty(1), pg_temp.sub(0), pg_temp.dec(0), '2027-01-10', pg_temp.d(2), 'pgTAP SDD B', 'mcdonalds', 7, '2027-01-04', 'DS', now(), 'site_changed'),
  (pg_temp.duty(1), pg_temp.sub(1), pg_temp.dec(1), '2027-01-10', pg_temp.d(1), 'pgTAP SDD A', 'mcdonalds', 7, '2027-01-04', 'DS', null, null),
  (pg_temp.duty(2), pg_temp.sub(3), null,           '2027-01-10', pg_temp.d(1), 'pgTAP SDD A', 'mcdonalds', 7, '2027-01-04', 'DS', now(), 'site_changed'),
  (pg_temp.duty(2), pg_temp.sub(2), null,           '2027-01-10', pg_temp.d(2), 'pgTAP SDD B', 'mcdonalds', 7, '2027-01-04', 'DS', null, null),
  (pg_temp.duty(3), pg_temp.sub(4), null,           '2027-01-11', pg_temp.d(3), 'pgTAP SDD P', 'planet-sports', 7, '2027-01-05', 'NS', null, null),
  (pg_temp.duty(4), pg_temp.sub(1), null,           '2027-01-20', pg_temp.d(1), 'pgTAP SDD A', 'mcdonalds', 7, '2027-01-14', 'DS', null, null);
insert into public.seven_day_advance_requests (id, guard_id, expected_date, expected_streak_start, detachment_id, client_kind, status, current_submission_id) values
  (pg_temp.adv(1), pg_temp.e(21), '2027-01-12', '2027-01-06', pg_temp.d(1), 'mcdonalds', 'for_approval', pg_temp.sub(5)),
  (pg_temp.adv(2), pg_temp.e(22), '2027-01-12', '2027-01-06', pg_temp.d(2), 'mcdonalds', 'for_approval', pg_temp.sub(6));
insert into public.seven_day_events (duty_id, advance_request_id, event, to_status, actor_login, guard_id, event_month) values
  (pg_temp.duty(1), null, 'created', 'pending_sa', null, null, null),
  (null, pg_temp.adv(1), 'advance_submitted', 'for_approval', pg_temp.u(1), null, null),
  (null, pg_temp.adv(2), 'advance_submitted', 'for_approval', pg_temp.u(2), null, null),
  (null, null, 'repeat', null, null, pg_temp.e(21), '2027-01-01');

-- ===== MATRIX: seven_day_caller_can (privileged connection, claims set per user) ====================================================
select pg_temp.act(5);
select ok(pg_temp.cc('read', 1, '2027-01-10') and pg_temp.cc('submit', 1, '2027-01-10') and pg_temp.cc('decide', 1, '2027-01-10'), 'admin with view + edit: read, submit (on behalf), decide');
select ok(pg_temp.cc('read', 3, '2027-02-01', 'planet-sports') and pg_temp.cc('decide', 3, '2027-02-01', 'planet-sports'), 'admin: any site and date, either client');
select ok(not pg_temp.cc('read', 1, '2027-01-10', 'other') and not pg_temp.cc('submit', 1, '2027-01-10', null), 'a client kind outside the two is refused (read and submit)');
select ok(not pg_temp.cc('erase', 1, '2027-01-10'), 'an unknown action is false');
select pg_temp.act(12);
select ok(pg_temp.cc('read', 1, '2027-01-10') and pg_temp.cc('decide', 1, '2027-01-10'), 'department_manager (admin tier without the literal admin): read + decide');
select pg_temp.act(7);
select ok(pg_temp.cc('read', 1, '2027-01-10') and not pg_temp.cc('submit', 1, '2027-01-10') and not pg_temp.cc('decide', 1, '2027-01-10'), 'admin view-only (edit restricted): reads, cannot submit or decide');
select pg_temp.act(6);
select ok(not pg_temp.cc('read', 1, '2027-01-10') and not pg_temp.cc('submit', 1, '2027-01-10') and not pg_temp.cc('decide', 1, '2027-01-10'),
  'admin read-restricted on reports-sa (edit right kept): nothing, and cannot decide');
select pg_temp.act(8);
select ok(not pg_temp.cc('read', 1, '2027-01-10') and not pg_temp.cc('decide', 1, '2027-01-10'), 'unclassified admin: nothing');
select pg_temp.act(9);
select ok(not pg_temp.cc('read', 1, '2027-01-10') and not pg_temp.cc('submit', 1, '2027-01-10') and not pg_temp.cc('decide', 1, '2027-01-10'),
  'MIXED ROLES: a read-restricted admin who also holds sa + supervisor and is assigned to the site gets nothing through the operational role');
select pg_temp.act(1);
select ok(pg_temp.cc('read', 1, '2027-01-10') and pg_temp.cc('submit', 1, '2027-01-10') and not pg_temp.cc('decide', 1, '2027-01-10'), 'SA of A: read + submit at A, never decide');
select ok(not pg_temp.cc('read', 2, '2027-01-10') and not pg_temp.cc('submit', 2, '2027-01-10'), 'SA of A: nothing at B');
select pg_temp.act(3);
select ok(pg_temp.cc('read', 1, '2027-01-10') and not pg_temp.cc('submit', 1, '2027-01-10') and not pg_temp.cc('decide', 1, '2027-01-10'), 'supervisor-only of A: reads, cannot submit or decide');
select pg_temp.act(4);
select ok(pg_temp.cc('read', 1, '2027-01-10') and pg_temp.cc('read', 1, '2027-01-12'), 'coverer: reads A on the covered dates (both window edges)');
select ok(not pg_temp.cc('read', 1, '2027-01-13') and not pg_temp.cc('read', 1, '2027-01-09'), 'coverer: a date outside the window is not readable');
select ok(not pg_temp.cc('submit', 1, '2027-01-10') and not pg_temp.cc('decide', 1, '2027-01-10'), 'coverer: coverage never grants a write');
select pg_temp.act(10);
select ok(not pg_temp.cc('read', 1, '2027-01-10') and not pg_temp.cc('submit', 1, '2027-01-10'), 'inactive SA: nothing');
select pg_temp.act(11);
select ok(not pg_temp.cc('read', 1, '2027-01-10'), 'guard login: nothing');
select set_config('request.jwt.claims', '{}', true);
select ok(not pg_temp.cc('read', 1, '2027-01-10'), 'no login (claims empty): nothing');

-- ===== READS: the SELECT policies, as the real session role ==========================================================================
set local role authenticated;
select pg_temp.act(1);
select is(pg_temp.vd(), '01,04',  'SA of A reads the days at A');
select is(pg_temp.vl(), '01L,04L', 'SA of A: live links only; the old link of the former site (snapshot B) is hidden');
select is(pg_temp.vs(), '01,05',  'SA of A: the submissions behind the visible links and advance request, not the former site''s');
select is(pg_temp.vc(), '01',     'SA of A: the decision of a visible link, not the former site''s decision');
select is(pg_temp.va(), '01',     'SA of A: the advance request at A');
select is(pg_temp.ve(), 'created:01,advance_submitted:01', 'SA of A: events of a readable day / request; the repeat event is hidden');
select pg_temp.act(2);
select is(pg_temp.vd(), '02',  'SA of B reads only the day at B (the day''s site changed from A: the former site loses it)');
select is(pg_temp.vl(), '02L', 'SA of B: the live link; the old link snapshotted at A is hidden');
select is(pg_temp.vs(), '02,06', 'SA of B: only submissions of its own live links and advance request');
select is(pg_temp.va(), '02',  'SA of B: the advance request at B');
select pg_temp.act(3);
select is(pg_temp.vd(), '01,04', 'supervisor-only of A: reads the days at A');
select pg_temp.act(4);
select is(pg_temp.vd(), '01',   'coverer: only the day inside the coverage window');
select is(pg_temp.vl(), '01L',  'coverer: the live link of that day, no superseded link');
select is(pg_temp.va(), '01',   'coverer: the advance request whose expected date is covered');
select pg_temp.act(5);
select is(pg_temp.vd(), '01,02,03,04', 'admin (full): every day of both clients');
select is(pg_temp.vl(), '01S,01L,02S,02L,03L,04L', 'admin (full): the whole history, superseded links included');
select is(pg_temp.vs(), '00,01,02,03,04,05,06', 'admin (full): every submission');
select is(pg_temp.vc(), '00,01', 'admin (full): every decision');
select is(pg_temp.va(), '01,02', 'admin (full): every advance request');
select is(pg_temp.ve(), 'created:01,advance_submitted:01,advance_submitted:02,repeat:g', 'admin (full): every event, the repeat event too');
select pg_temp.act(12);
select is(pg_temp.vd(), '01,02,03,04', 'department_manager reads everything');
select pg_temp.act(7);
select is(pg_temp.vd(), '01,02,03,04', 'admin view-only reads everything');
select pg_temp.act(6);
select is(pg_temp.vd() || '|' || pg_temp.vl() || '|' || pg_temp.vs() || '|' || pg_temp.vc() || '|' || pg_temp.va() || '|' || pg_temp.ve(), '|||||', 'admin read-restricted on reports-sa: sees no table (even with the edit right)');
select pg_temp.act(8);
select is(pg_temp.vd() || '|' || pg_temp.va(), '|', 'unclassified admin: nothing');
select pg_temp.act(9);
select is(pg_temp.vd() || '|' || pg_temp.vl() || '|' || pg_temp.va() || '|' || pg_temp.ve(), '|||', 'MIXED ROLES: restricted admin + sa + own-site scope reads nothing, in any table');
select pg_temp.act(10);
select is(pg_temp.vd() || '|' || pg_temp.vl() || '|' || pg_temp.va(), '||', 'inactive SA: nothing');
select pg_temp.act(11);
select is(pg_temp.vd() || '|' || pg_temp.va(), '|', 'guard login: nothing');
select set_config('request.jwt.claims', '{}', true);
select is(pg_temp.vd(), '', 'no login: nothing');

-- ===== GRANTS (session roles) ==================================================================================================
reset role;
select is((select count(*)::int from unnest(array['seven_day_duties','seven_day_submissions','seven_day_decisions','seven_day_duty_links','seven_day_advance_requests','seven_day_events']) t
            where has_table_privilege('authenticated', 'public.' || t, 'SELECT')), 6, 'authenticated reads the six data tables');
select is((select count(*)::int from unnest(array['seven_day_duties','seven_day_submissions','seven_day_decisions','seven_day_duty_links','seven_day_advance_requests','seven_day_events','seven_day_control']) t,
                                   unnest(array['INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
            where has_table_privilege('authenticated', 'public.' || t, p)), 0, 'authenticated holds no write / DDL privilege on any seven_day table');
select is((select count(*)::int from unnest(array['seven_day_duties','seven_day_submissions','seven_day_decisions','seven_day_duty_links','seven_day_advance_requests','seven_day_events','seven_day_control']) t,
                                   unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
            where has_table_privilege('anon', 'public.' || t, p)), 0, 'anon holds nothing on any seven_day table');
select ok(not has_table_privilege('authenticated', 'public.seven_day_control', 'SELECT'), 'seven_day_control: no session SELECT (read through seven_day_status())');
select is((select count(*)::int from pg_class c where c.relnamespace = 'public'::regnamespace and c.relname like 'seven_day%' and c.relkind = 'S'
            and (has_sequence_privilege('authenticated', c.oid, 'USAGE') or has_sequence_privilege('authenticated', c.oid, 'SELECT') or has_sequence_privilege('authenticated', c.oid, 'UPDATE')
              or has_sequence_privilege('anon', c.oid, 'USAGE') or has_sequence_privilege('anon', c.oid, 'SELECT') or has_sequence_privilege('anon', c.oid, 'UPDATE'))), 0,
  'no session role holds any privilege on a seven_day sequence');
select ok((select count(*) from pg_class c where c.relnamespace = 'public'::regnamespace and c.relname like 'seven\_day%' and c.relkind = 'S') >= 2, 'the identity sequences exist (so the check above is not vacuous)');
select is((select count(*)::int from pg_class c where c.relnamespace = 'public'::regnamespace and c.relname like 'seven\_day%' and c.relkind = 'r' and c.relrowsecurity), 7, 'RLS is enabled on all seven tables');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename like 'seven\_day%' and cmd <> 'SELECT'), 0, 'no policy for a write command anywhere');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'seven_day_control'), 0, 'the control table has no policy at all');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename like 'seven\_day%' and roles <> array['authenticated']::name[]), 0, 'every policy is for authenticated only');

-- direct writes through the session roles are refused (42501), whoever the caller is
set local role authenticated;
select pg_temp.act(5);
select is(pg_temp.st($$insert into public.seven_day_duties (guard_id, work_date, detachment_id, client_kind, streak_start, streak_bounded, day_number, status)
  values ('27100000-0000-4000-8000-0000000b0021', '2027-02-01', '27100000-0000-4000-8000-0000000d0001', 'mcdonalds', '2027-01-26', true, 7, 'approved')$$), '42501', 'admin: a direct INSERT of a duty is refused (no write grant)');
select is(pg_temp.st($$update public.seven_day_duties set status = 'approved'$$), '42501', 'admin: a direct UPDATE of a duty is refused');
select is(pg_temp.st($$delete from public.seven_day_duties$$), '42501', 'admin: a direct DELETE of a duty is refused');
select is(pg_temp.st($$update public.seven_day_duty_links set decision_id = null$$), '42501', 'admin: a direct UPDATE of a link is refused');
select is(pg_temp.st($$delete from public.seven_day_events$$), '42501', 'admin: a direct DELETE of an event is refused');
select is(pg_temp.st($$insert into public.seven_day_decisions (submission_id, outcome, decided_by_login) values (gen_random_uuid(), 'approved', gen_random_uuid())$$), '42501', 'admin: a direct INSERT of a decision is refused');
select is(pg_temp.st($$update public.seven_day_advance_requests set status = 'approved'$$), '42501', 'admin: a direct UPDATE of an advance request is refused');
select is(pg_temp.st($$select * from public.seven_day_control$$), '42501', 'admin: seven_day_control cannot be read directly');
select is(pg_temp.st($$update public.seven_day_control set activated_at = now(), floor = current_date$$), '42501', 'admin: nobody can activate through a session');
select pg_temp.act(1);
select is(pg_temp.st($$update public.seven_day_submissions set reason_text = 'rewritten by the submitter'$$), '42501', 'SA: a submission cannot be rewritten');
select is(pg_temp.st($$insert into public.seven_day_submissions (reason_preset, reason_text, submitted_by_login) values ('other', 'a forged justification', gen_random_uuid())$$), '42501', 'SA: a justification cannot be forged by INSERT');
reset role;
set local role anon;
select is(pg_temp.st($$select count(*) from public.seven_day_duties$$), '42501', 'anon: cannot read the days');
select is(pg_temp.st($$select count(*) from public.seven_day_events$$), '42501', 'anon: cannot read the events');
select is(pg_temp.st($$select * from public.seven_day_status()$$), '42501', 'anon: cannot call seven_day_status()');
reset role;

-- ===== ROUTINES: every function is closed to PUBLIC / anon on purpose and opened explicitly =============================
select ok(has_function_privilege('authenticated', 'public.seven_day_status()', 'EXECUTE') and has_function_privilege('service_role', 'public.seven_day_status()', 'EXECUTE'),
  'seven_day_status(): authenticated + service_role may call it');
select ok(not has_function_privilege('anon', 'public.seven_day_status()', 'EXECUTE'), 'seven_day_status(): anon may not');
select ok(has_function_privilege('authenticated', 'public.can_view_reports_sa_section()', 'EXECUTE') and not has_function_privilege('anon', 'public.can_view_reports_sa_section()', 'EXECUTE'),
  'can_view_reports_sa_section(): authenticated yes, anon no');
select is((select count(*)::int from unnest(array['public.seven_day_caller_can(text, uuid, date, text)', 'public.seven_day_actor()', 'public.seven_day_client_kind(uuid)',
                                              'public.seven_day_identity_conflict(uuid, uuid[])']) f
            where has_function_privilege('authenticated', f, 'EXECUTE') or has_function_privilege('anon', f, 'EXECUTE')), 0,
  'the private helpers (caller_can, actor, client_kind, identity_conflict) are not callable by a session');
select is((select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname like 'seven\_day%' and p.prosecdef and (p.proconfig is null or not ('search_path=""' = any(p.proconfig)))), 0,
  'every seven_day DEFINER routine pins search_path to empty');
select is((select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and (p.proname like 'seven\_day%' or p.proname = 'can_view_reports_sa_section')
              and exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0)), 0,
  'no seven_day routine keeps a PUBLIC EXECUTE grant');

-- ===== control: the singleton, activation immutable ======================================================================
select is((select count(*)::int from public.seven_day_control), 1, 'seven_day_control holds exactly one row');
select is((select s.active::text || '|' || coalesce(s.floor::text, 'null') || '|' || s.paused::text from public.seven_day_status() s), 'false|null|false', 'a fresh install: not active, no floor, not paused');
select is(pg_temp.st($$insert into public.seven_day_control (id) values (false)$$), '23514', 'a second control row is refused (id must be true)');
select is(pg_temp.st($$insert into public.seven_day_control (id) values (true)$$), '23505', 'the singleton cannot be inserted twice');
select is(pg_temp.st($$delete from public.seven_day_control$$), '55000', 'the control row cannot be deleted');
select is(pg_temp.st($$truncate public.seven_day_control$$), '55000', 'the control table cannot be truncated');
select is(pg_temp.st($$update public.seven_day_control set activated_at = now()$$), '23514', 'activated_at without a floor is refused (the pair CHECK)');
select is(pg_temp.st($$update public.seven_day_control set reconcile_paused = true, refresh_generation = 4, delivered_through_event_id = 9$$), 'ok', 'pausing and the counters are free to change');
update public.seven_day_control set reconcile_paused = false;
update public.seven_day_control set activated_at = '2027-01-03 00:00+08', floor = '2026-12-16';
select is((select s.active::text || '|' || s.floor::text from public.seven_day_status() s), 'true|2026-12-16', 'after activation: active with the floor');
select is(pg_temp.st($$update public.seven_day_control set floor = '2026-12-01'$$), '55000', 'the floor cannot be moved once set');
select is(pg_temp.st($$update public.seven_day_control set activated_at = null, floor = null$$), '55000', 'activation cannot be undone');
select is(pg_temp.st($$update public.seven_day_control set activated_at = now()$$), '55000', 'activated_at cannot be rewritten');
select is(pg_temp.st($$update public.seven_day_control set reconcile_paused = true$$), 'ok', 'pausing after activation works');
select is((select s.active::text || '|' || s.paused::text from public.seven_day_status() s), 'true|true', 'paused is separate from active: pausing never deactivates');
update public.seven_day_control set reconcile_paused = false;

-- ===== TRIGGERS: links, submissions, decisions, events =====================================================================
select is(pg_temp.st($$update public.seven_day_duty_links set work_date = '2027-03-01' where duty_id = '27100000-0000-4000-8000-000000dd0004'$$), '55000', 'a link''s day cannot be rewritten');
select is(pg_temp.st($$update public.seven_day_duty_links set detachment_name_snapshot = 'renamed' where duty_id = '27100000-0000-4000-8000-000000dd0004'$$), '55000', 'a link''s site snapshot cannot be rewritten');
select is(pg_temp.st($$update public.seven_day_duty_links set submission_id = '27100000-0000-4000-8000-000000ee0002' where duty_id = '27100000-0000-4000-8000-000000dd0004'$$), '55000', 'a link cannot be moved to another submission');
select is(pg_temp.st($$update public.seven_day_duty_links set decision_id = '27100000-0000-4000-8000-000000cc0001' where duty_id = '27100000-0000-4000-8000-000000dd0004'$$), 'ok', 'a link takes its decision once (null to a value)');
select is(pg_temp.st($$update public.seven_day_duty_links set decision_id = '27100000-0000-4000-8000-000000cc0000' where duty_id = '27100000-0000-4000-8000-000000dd0004'$$), '55000', 'a link''s decision cannot be swapped');
select is(pg_temp.st($$update public.seven_day_duty_links set decision_id = null where duty_id = '27100000-0000-4000-8000-000000dd0004'$$), '55000', 'a link''s decision cannot be cleared');
select is(pg_temp.st($$update public.seven_day_duty_links set superseded_at = now(), superseded_reason = 'voided' where duty_id = '27100000-0000-4000-8000-000000dd0004'$$), 'ok', 'a link is superseded once');
select is(pg_temp.st($$update public.seven_day_duty_links set superseded_reason = 'restored' where duty_id = '27100000-0000-4000-8000-000000dd0004'$$), '55000', 'a link''s supersede reason cannot be changed');
select is(pg_temp.st($$update public.seven_day_duty_links set superseded_at = null, superseded_reason = null where duty_id = '27100000-0000-4000-8000-000000dd0004'$$), '55000', 'a superseded link cannot be revived');
select is(pg_temp.st($$update public.seven_day_duty_links set superseded_at = now(), superseded_reason = 'invented' where duty_id = '27100000-0000-4000-8000-000000dd0002' and superseded_at is null$$), '23514', 'a supersede reason outside the list is refused');
select is(pg_temp.st($$delete from public.seven_day_duty_links where duty_id = '27100000-0000-4000-8000-000000dd0004'$$), '55000', 'a link cannot be deleted');
select is(pg_temp.st($$truncate public.seven_day_duty_links$$), '55000', 'links cannot be truncated');
select is(pg_temp.st($$update public.seven_day_submissions set reason_text = 'a rewritten justification' where id = '27100000-0000-4000-8000-000000ee0001'$$), '55000', 'a submission is immutable');
select is(pg_temp.st($$delete from public.seven_day_submissions where id = '27100000-0000-4000-8000-000000ee0001'$$), '55000', 'a submission cannot be deleted');
select is(pg_temp.st($$update public.seven_day_decisions set outcome = 'rejected' where id = '27100000-0000-4000-8000-000000cc0001'$$), '55000', 'a decision is immutable');
select is(pg_temp.st($$delete from public.seven_day_decisions where id = '27100000-0000-4000-8000-000000cc0001'$$), '55000', 'a decision cannot be deleted');
select is(pg_temp.st($$update public.seven_day_events set event = 'approved' where duty_id = '27100000-0000-4000-8000-000000dd0001'$$), '55000', 'an event is immutable');
select is(pg_temp.st($$delete from public.seven_day_events$$), '55000', 'events cannot be deleted');
select is(pg_temp.st($$truncate public.seven_day_events$$), '55000', 'events cannot be truncated');

-- ===== CHECKS and indexes ===================================================================================================
select is(pg_temp.st($$insert into public.seven_day_decisions (submission_id, outcome, note, decided_by_login) values ('27100000-0000-4000-8000-000000ee0002', 'returned', null, gen_random_uuid())$$), '23514', 'a return without a note is refused by the table CHECK');
select is(pg_temp.st($$insert into public.seven_day_decisions (submission_id, outcome, note, decided_by_login) values ('27100000-0000-4000-8000-000000ee0002', 'rejected', 'too short', gen_random_uuid())$$), '23514', 'a rejection note under 10 characters is refused');
select is(pg_temp.st($$insert into public.seven_day_decisions (submission_id, outcome, note, decided_by_login) values ('27100000-0000-4000-8000-000000ee0002', 'reopened', null, gen_random_uuid())$$), '23514', 'a reopen without a note is refused');
select is(pg_temp.st($$insert into public.seven_day_submissions (reason_preset, reason_text, submitted_by_login) values ('other', 'short', gen_random_uuid())$$), '23514', 'a reason under 10 characters is refused');
select is(pg_temp.st($$insert into public.seven_day_submissions (reason_preset, reason_text, submitted_by_login) values ('other', repeat('x', 1001), gen_random_uuid())$$), '23514', 'a reason over 1000 characters is refused');
select is(pg_temp.st($$insert into public.seven_day_submissions (reason_preset, reason_text, submitted_by_login) values ('holiday', 'a long enough reason', gen_random_uuid())$$), '23514', 'a preset outside the list is refused');
select is(pg_temp.st($$insert into public.seven_day_duties (guard_id, work_date, detachment_id, client_kind, streak_start, streak_bounded, day_number, status)
  values ('27100000-0000-4000-8000-0000000b0021', '2027-01-10', '27100000-0000-4000-8000-0000000d0002', 'mcdonalds', '2027-01-04', true, 7, 'pending_sa')$$), '23514', 'a pending day without pending_since is refused');
select is(pg_temp.st($$insert into public.seven_day_duties (guard_id, work_date, detachment_id, client_kind, streak_start, streak_bounded, day_number, status, pending_since)
  values ('27100000-0000-4000-8000-0000000b0021', '2027-01-10', '27100000-0000-4000-8000-0000000d0002', 'mcdonalds', '2027-01-04', true, 7, 'pending_sa', now())$$), '23505', 'one row per (guard, work_date)');
select is(pg_temp.st($$insert into public.seven_day_duties (guard_id, work_date, detachment_id, client_kind, streak_start, streak_bounded, day_number, status)
  values ('27100000-0000-4000-8000-0000000b0021', '2027-03-01', '27100000-0000-4000-8000-0000000d0002', 'other', '2027-02-23', true, 7, 'approved')$$), '23514', 'a client kind outside the two is refused on a day');
select is(pg_temp.st($$insert into public.seven_day_duty_links (duty_id, submission_id, work_date, detachment_id_snapshot, detachment_name_snapshot, client_kind_snapshot, day_number_snapshot, streak_start_snapshot)
  values ('27100000-0000-4000-8000-000000dd0002', '27100000-0000-4000-8000-000000ee0002', '2027-01-10', '27100000-0000-4000-8000-0000000d0002', 'pgTAP SDD B', 'mcdonalds', 7, '2027-01-04')$$), '23505', 'a day has at most one live link');
select is(pg_temp.st($$insert into public.seven_day_advance_requests (guard_id, expected_date, expected_streak_start, detachment_id, client_kind, status, current_submission_id)
  values ('27100000-0000-4000-8000-0000000b0021', '2027-01-12', '2027-01-06', '27100000-0000-4000-8000-0000000d0001', 'mcdonalds', 'for_approval', '27100000-0000-4000-8000-000000ee0005')$$), '23505', 'one open advance request per (guard, expected date)');
update public.seven_day_advance_requests set status = 'expired' where id = pg_temp.adv(1);
select is(pg_temp.st($$insert into public.seven_day_advance_requests (guard_id, expected_date, expected_streak_start, detachment_id, client_kind, status, current_submission_id)
  values ('27100000-0000-4000-8000-0000000b0021', '2027-01-12', '2027-01-06', '27100000-0000-4000-8000-0000000d0001', 'mcdonalds', 'for_approval', '27100000-0000-4000-8000-000000ee0005')$$), 'ok', 'an expired request frees the slot');
select is(pg_temp.st($$insert into public.seven_day_events (event, guard_id, event_month) values ('repeat', '27100000-0000-4000-8000-0000000b0021', '2027-01-01')$$), '23505', 'the repeat event is written once per (guard, month)');
select is(pg_temp.st($$insert into public.seven_day_events (event, guard_id, event_month) values ('repeat', '27100000-0000-4000-8000-0000000b0021', '2027-02-01')$$), 'ok', 'a repeat for another month is a new event');
select is(pg_temp.st($$insert into public.seven_day_events (event) values ('repeat')$$), '23514', 'a repeat event needs its guard and month');
select is(pg_temp.st($$insert into public.seven_day_events (duty_id, event) values ('27100000-0000-4000-8000-000000dd0003', 'overdue')$$), '23514', 'an overdue event needs its episode (pending_since)');
select is(pg_temp.st($$insert into public.seven_day_events (duty_id, event, pending_since) values ('27100000-0000-4000-8000-000000dd0003', 'overdue', '2027-01-12 08:00+08')$$), 'ok', 'an overdue event is written for an episode');
select is(pg_temp.st($$insert into public.seven_day_events (duty_id, event, pending_since) values ('27100000-0000-4000-8000-000000dd0003', 'overdue', '2027-01-12 08:00+08')$$), '23505', 'the same episode is never reminded twice');
select is(pg_temp.st($$insert into public.seven_day_events (duty_id, advance_request_id, event) values ('27100000-0000-4000-8000-000000dd0003', '27100000-0000-4000-8000-000000aa0002', 'created')$$), '23514', 'an event names a day or a request, not both');
select is(pg_temp.st($$insert into public.seven_day_events (event) values ('created')$$), '23514', 'an event other than repeat names a day or a request');
select is(pg_temp.st($$insert into public.seven_day_events (duty_id, event) values ('27100000-0000-4000-8000-000000dd0003', 'made_up')$$), '23514', 'an event kind outside the list is refused');

select * from finish();
rollback;
