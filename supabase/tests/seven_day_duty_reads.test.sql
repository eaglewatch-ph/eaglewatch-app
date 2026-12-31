-- Proof for the 7th-Day Duty read routines, the activation function and the registry rows (migrations 20270221100400 / 20270221100500 / 20270318100000), executed as the REAL session roles
-- (`set local role` + request.jwt.claims). Run by `supabase test db`. Everything rolls back; synthetic fixtures only (.invalid addresses, fixed UUIDs).
-- What each block catches (the production failure):
--   PAGE      a restricted admin, a supervisor-only login, a coverer outside the dated window or a former-site SA reading groups they must not (the routines are INVOKER: RLS decides);
--             the former site's SA reading the old reasons through the superseded links; a paging that repeats or skips a group when two share a last day; a LIKE wildcard in the search.
--   HISTORY   a guard's history missing the other client (null client + guard id), the repeat count (3+ streaks this month) not read at read time.
--   LOOKUP    Non-Compliance showing a menu / chip wrongly: each eligible value (inactive / case / pre_floor / awaiting_sync), and a day the caller cannot read never reported as a case.
--   BY ID     a deep link opening a day outside the caller's scope (P0002 instead).
--   COUNT     a badge counting work the viewer cannot act on (view-only admin, coverer, supervisor-only).
--   ACTIVATE  activation closing the legacy path with no payroll data (replay), or with no covering period, or moving the floor on a second call; reachable by a session.
--   GRANTS    a read routine executable by anon / PUBLIC; a DEFINER read bypassing RLS; an unpinned search_path.
--   REGISTRY  a notifiable event kind without an (enabled, in-app only, personal source) registry row.
--   SETS      the set-based read handing a day, a link or an advance request another row's submission or decision (migration 20270318100000).
--   OWN       an approver with a second login linked to the same employee offered their own day / request (or their own decision to reopen): the page compares logins,
--             the decision compares the PERSON, so the whole write fails with P0403 (migration 20270312100000).
-- Users: 1 SA of A · 2 SA of B · 3 supervisor-only of A · 4 coverer of A (01-10..12) · 5 admin (view + edit) · 6 read-restricted admin · 7 view-only admin · 8 unclassified admin ·
--        9 read-restricted admin who is also sa + supervisor at A · 10 inactive SA · 11 guard · 12 department_manager · 13, 14 (OWN only) two more admin logins of user 1's employee. Sites A, B (McDonalds), P (Planet Sports).
-- Duties: 01 A 01-10 approved (old link at B) · 02 B 01-10 for_approval (old link at A) · 03 P 01-11 pending · 04 A 01-20 for_approval · 05 A 01-25 pending 3 days (overdue) · 11..13 guard 23 (current month) and 14, 15 guard 24 (previous month), both at P.
-- The January 2027 days are fixed dates; everything that follows the clock sits at the Planet Sports site, so no McDonalds list, count or page position depends on today's date.
begin;
create extension if not exists pgtap with schema extensions;
select plan(106);

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('27300000-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.e(n int) returns uuid language sql immutable as $$ select ('27300000-0000-4000-8000-0000000b' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.d(n int) returns uuid language sql immutable as $$ select ('27300000-0000-4000-8000-0000000d' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.duty(n int) returns uuid language sql immutable as $$ select ('27300000-0000-4000-8000-000000dd' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.sub(n int) returns uuid language sql immutable as $$ select ('27300000-0000-4000-8000-000000ee' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.dec(n int) returns uuid language sql immutable as $$ select ('27300000-0000-4000-8000-000000cc' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.adv(n int) returns uuid language sql immutable as $$ select ('27300000-0000-4000-8000-000000aa' || lpad(n::text, 4, '0'))::uuid $$;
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
select pg_temp.u(n), 'pgtap-sdr-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 12) n;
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
  ('27300000-0000-4000-8000-0000000c0001', 'McDonalds'), ('27300000-0000-4000-8000-0000000c0002', 'Planet Sports');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  (pg_temp.d(1), 'pgTAP SDR A', 'NCR', 'Pgtap City', '27300000-0000-4000-8000-0000000c0001', '2025-01-01'),
  (pg_temp.d(2), 'pgTAP SDR B', 'NCR', 'Pgtap City', '27300000-0000-4000-8000-0000000c0001', '2025-01-01'),
  (pg_temp.d(3), 'pgTAP SDR P', 'NCR', 'Pgtap City', '27300000-0000-4000-8000-0000000c0002', '2025-01-01');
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
  (pg_temp.duty(1), pg_temp.sub(0), pg_temp.dec(0), '2027-01-10', pg_temp.d(2), 'pgTAP SDR B', 'mcdonalds', 7, '2027-01-04', 'DS', now(), 'site_changed'),
  (pg_temp.duty(1), pg_temp.sub(1), pg_temp.dec(1), '2027-01-10', pg_temp.d(1), 'pgTAP SDR A', 'mcdonalds', 7, '2027-01-04', 'DS', null, null),
  (pg_temp.duty(2), pg_temp.sub(3), null,           '2027-01-10', pg_temp.d(1), 'pgTAP SDR A', 'mcdonalds', 7, '2027-01-04', 'DS', now(), 'site_changed'),
  (pg_temp.duty(2), pg_temp.sub(2), null,           '2027-01-10', pg_temp.d(2), 'pgTAP SDR B', 'mcdonalds', 7, '2027-01-04', 'DS', null, null),
  (pg_temp.duty(3), pg_temp.sub(4), null,           '2027-01-11', pg_temp.d(3), 'pgTAP SDR P', 'planet-sports', 7, '2027-01-05', 'NS', null, null),
  (pg_temp.duty(4), pg_temp.sub(1), null,           '2027-01-20', pg_temp.d(1), 'pgTAP SDR A', 'mcdonalds', 7, '2027-01-14', 'DS', null, null);
insert into public.seven_day_advance_requests (id, guard_id, expected_date, expected_streak_start, detachment_id, client_kind, status, current_submission_id) values
  (pg_temp.adv(1), pg_temp.e(21), '2027-01-12', '2027-01-06', pg_temp.d(1), 'mcdonalds', 'for_approval', pg_temp.sub(5)),
  (pg_temp.adv(2), pg_temp.e(22), '2027-01-12', '2027-01-06', pg_temp.d(2), 'mcdonalds', 'for_approval', pg_temp.sub(6));
insert into public.seven_day_events (duty_id, advance_request_id, event, to_status, actor_login, guard_id, event_month) values
  (pg_temp.duty(1), null, 'created', 'pending_sa', null, null, null),
  (null, pg_temp.adv(1), 'advance_submitted', 'for_approval', pg_temp.u(1), null, null),
  (null, pg_temp.adv(2), 'advance_submitted', 'for_approval', pg_temp.u(2), null, null),
  (null, null, 'repeat', null, null, pg_temp.e(21), '2027-01-01');


-- extra fixtures for the reads: names / codes (search), an OVERDUE day at A (guard 22), three streaks of guard 23 in the CURRENT PHT month and two of guard 24 in the PREVIOUS one, both at the Planet Sports site (the read-time "3+ streaks this month" count)
update public.employees set full_name = 'Sdr Alpha', guard_code = 'SDR-21' where id = pg_temp.e(21);
update public.employees set full_name = 'Sdr Bravo', guard_code = 'SDR-22' where id = pg_temp.e(22);
insert into public.employees (id, employee_type, status, linked_user_ids, full_name, guard_code) values (pg_temp.e(23), 'guard', 'on_duty', '{}', 'Sdr Charlie', 'SDR-23');
insert into public.seven_day_duties (id, guard_id, work_date, detachment_id, client_kind, shift, streak_start, streak_bounded, day_number, status, pending_since) values
  (pg_temp.duty(5), pg_temp.e(22), '2027-01-25', pg_temp.d(1), 'mcdonalds', 'DS', '2027-01-19', true, 7, 'pending_sa', now() - interval '3 days');
insert into public.employees (id, employee_type, status, linked_user_ids, full_name, guard_code) values (pg_temp.e(24), 'guard', 'on_duty', '{}', 'Sdr Delta', 'SDR-24');
insert into public.seven_day_duties (id, guard_id, work_date, detachment_id, client_kind, shift, streak_start, streak_bounded, day_number, status, pending_since)
select pg_temp.duty(10 + n), pg_temp.e(23), (m + (n * 7 + 1))::date + 6, pg_temp.d(3), 'planet-sports', 'DS', (m + (n * 7 + 1))::date, true, 7, 'pending_sa', now()
  from (select date_trunc('month', (now() at time zone 'Asia/Manila'))::date as m) x, generate_series(0, 2) n;
insert into public.seven_day_duties (id, guard_id, work_date, detachment_id, client_kind, shift, streak_start, streak_bounded, day_number, status, pending_since)
select pg_temp.duty(14 + n), pg_temp.e(24), (m + (n * 7 + 1))::date + 6, pg_temp.d(3), 'planet-sports', 'DS', (m + (n * 7 + 1))::date, true, 7, 'pending_sa', now()
  from (select (date_trunc('month', (now() at time zone 'Asia/Manila')) - interval '1 month')::date as m) x, generate_series(0, 1) n;
create function pg_temp.gs(j jsonb) returns text language sql immutable as $$
  select coalesce(string_agg(right(g ->> 'guard_id', 2) || '@' || (g ->> 'streak_start') || '[' ||
           (select string_agg(right(dy ->> 'id', 2), ',' order by ord) from jsonb_array_elements(g -> 'days') with ordinality t(dy, ord)) || ']', ' ' order by o), '')
    from jsonb_array_elements(j -> 'groups') with ordinality x(g, o) where (g ->> 'guard_id') not like '%0023' and (g ->> 'guard_id') not like '%0024' $$;
create function pg_temp.lk(j jsonb) returns int language sql immutable as $$
  select coalesce(sum(jsonb_array_length(dy -> 'links')), 0)::int from jsonb_array_elements(j -> 'groups') g, jsonb_array_elements(g -> 'days') dy $$;
create function pg_temp.pg(p_client text default 'mcdonalds', p_status text[] default null, p_det int default null, p_sa int default null, p_guard int default null,
                           p_search text default null, p_overdue boolean default false, p_off int default 0, p_lim int default 25) returns jsonb language sql stable as $$
  select public.seven_day_page(p_client, p_status, case when p_det is null then null else pg_temp.d(p_det) end, case when p_sa is null then null else pg_temp.e(p_sa) end,
                               case when p_guard is null then null else pg_temp.e(p_guard) end, p_search, p_overdue, p_off, p_lim) $$;
create function pg_temp.lu(p_g int, p_day text) returns text language sql stable as $$
  select coalesce(string_agg(eligible || ':' || coalesce(status, '-'), ','), 'none') from public.seven_day_lookup(jsonb_build_array(jsonb_build_object('guard_id', pg_temp.e(p_g), 'work_date', p_day))) $$;
grant execute on function pg_temp.gs(jsonb), pg_temp.lk(jsonb), pg_temp.pg(text, text[], int, int, int, text, boolean, int, int), pg_temp.lu(int, text) to public;

-- ===== PAGE: scoping per matrix row =================================================================================================
set local role authenticated;
select pg_temp.act(5);
select is(pg_temp.gs(pg_temp.pg()), '22@2027-01-19[05] 21@2027-01-14[04] 21@2027-01-04[01] 22@2027-01-04[02]', 'admin (view + edit): every McDonalds group, newest last day first');
select is((pg_temp.pg() ->> 'total_groups')::int, 4, 'admin: total_groups counts every group of the filter (the 4 McDonalds groups of January)');
select is((pg_temp.pg() ->> 'advance_total')::int, 2, 'admin: advance_total counts every open advance request of the filter (FAILS IF a list cut at its cap cannot be seen)');
select pg_temp.act(5);
select is(pg_temp.gs(pg_temp.pg('planet-sports')), '21@2027-01-05[03]', 'admin: the Planet Sports list holds only Planet Sports days');
select is(jsonb_array_length(pg_temp.pg() -> 'advance'), 2, 'admin: both open advance requests are listed');
select pg_temp.act(12);
select is(pg_temp.gs(pg_temp.pg()), '22@2027-01-19[05] 21@2027-01-14[04] 21@2027-01-04[01] 22@2027-01-04[02]', 'department_manager (admin tier without the literal admin) reads like an admin');
select pg_temp.act(7);
select is((pg_temp.pg() ->> 'total_groups')::int, (select count(*)::int from (select distinct guard_id, streak_start from public.seven_day_duties where client_kind = 'mcdonalds' and status <> 'void') x), 'view-only admin: reads every group');
select pg_temp.act(1);
select is(pg_temp.gs(pg_temp.pg()), '22@2027-01-19[05] 21@2027-01-14[04] 21@2027-01-04[01]', 'SA of A: only the groups at A (never B)');
select is(jsonb_array_length(pg_temp.pg() -> 'advance'), 1, 'SA of A: only the advance request of A');
select pg_temp.act(2);
select is(pg_temp.gs(pg_temp.pg()), '22@2027-01-04[02]', 'SA of B: only the group at B');
select pg_temp.act(3);
select is(pg_temp.gs(pg_temp.pg()), '22@2027-01-19[05] 21@2027-01-14[04] 21@2027-01-04[01]', 'supervisor-only of A: reads the own site');
select pg_temp.act(4);
select is(pg_temp.gs(pg_temp.pg()), '21@2027-01-04[01]', 'coverer: only the day inside the dated coverage window');
select pg_temp.act(6);
select is(pg_temp.gs(pg_temp.pg()), '', 'read-restricted admin: nothing');
select pg_temp.act(8);
select is(pg_temp.gs(pg_temp.pg()), '', 'unclassified admin: nothing');
select pg_temp.act(9);
select is(pg_temp.gs(pg_temp.pg()), '', 'MIXED ROLES: read-restricted admin who is also sa + supervisor at A: nothing');
select pg_temp.act(10);
select is(pg_temp.gs(pg_temp.pg()), '', 'inactive SA: nothing');
select pg_temp.act(11);
select is(pg_temp.gs(pg_temp.pg()), '', 'guard: nothing');

-- ===== PAGE: filters, counts, ties, history across both clients ====================================================================
select pg_temp.act(5);
select is(pg_temp.gs(pg_temp.pg(p_status => array['for_approval'])), '21@2027-01-14[04] 22@2027-01-04[02]', 'status filter: for_approval groups');
select is(pg_temp.gs(pg_temp.pg(p_overdue => true)), '22@2027-01-19[05]', 'overdue only: the day waiting more than 48 h');
select is(pg_temp.pg() -> 'counts' -> 'by_status', '{"void": 0, "approved": 1, "rejected": 0, "returned": 0, "pending_sa": 1, "for_approval": 2}'::jsonb, 'counts per status (days of the filter, not of the status)');
select is((pg_temp.pg() -> 'counts' ->> 'overdue')::int, 1, 'counts: one overdue day');
select is((pg_temp.pg() -> 'counts' ->> 'advance_for_approval')::int, 2, 'counts: two advance requests for approval');
select is(pg_temp.gs(pg_temp.pg(p_det => 2)), '22@2027-01-04[02]', 'detachment filter');
select is(pg_temp.gs(pg_temp.pg(p_sa => 1)), '22@2027-01-19[05] 21@2027-01-14[04] 21@2027-01-04[01]', 'SA filter: the groups of the sites that SA covers');
select is(pg_temp.gs(pg_temp.pg(p_search => 'ALPHA')), '21@2027-01-14[04] 21@2027-01-04[01]', 'search by name, case-insensitive');
select is(pg_temp.gs(pg_temp.pg(p_search => 'sdr-22')), '22@2027-01-19[05] 22@2027-01-04[02]', 'search by guard code');
select is(pg_temp.gs(pg_temp.pg(p_search => '%')), '', 'a LIKE wildcard is plain text in the search');
select is(pg_temp.gs(pg_temp.pg(p_off => 0, p_lim => 1)) || '|' || pg_temp.gs(pg_temp.pg(p_off => 1, p_lim => 1)) || '|' || pg_temp.gs(pg_temp.pg(p_off => 2, p_lim => 1)) || '|' || pg_temp.gs(pg_temp.pg(p_off => 3, p_lim => 1)),
          '22@2027-01-19[05]|21@2027-01-14[04]|21@2027-01-04[01]|22@2027-01-04[02]', 'paging one group at a time walks the whole list once (the two groups tied on 01-10 keep their order)');
select is(pg_temp.gs(pg_temp.pg(p_off => 4, p_lim => 1)), '', 'paging past the end is empty');
select is(pg_temp.gs(pg_temp.pg(null, p_guard => 21)), '21@2027-01-14[04] 21@2027-01-05[03] 21@2027-01-04[01]', 'guard history: both clients with a null client and the guard');
select is((select count(*)::int from jsonb_array_elements(pg_temp.pg(null, p_guard => 21) -> 'groups') g where g ->> 'client_kind' = 'planet-sports'), 1, 'guard history: includes the Planet Sports streak');
select is((select (g ->> 'repeat_this_month')::int from jsonb_array_elements(pg_temp.pg('planet-sports', null, null, null, 23) -> 'groups') g limit 1), 3, 'read-time repeat count: three streaks in the current month');
select is((select (g ->> 'repeat_this_month')::int from jsonb_array_elements(pg_temp.pg('planet-sports', null, null, null, 24) -> 'groups') g limit 1), 0, 'read-time repeat count: another guard with streaks of the previous month only: 0');
select is(pg_temp.lk(pg_temp.pg()), 5, 'admin: every link, live and superseded (d1 has 2, d2 has 2, d4 has 1)');
select pg_temp.act(1);
select is(pg_temp.lk(pg_temp.pg()), 2, 'SA of A: the superseded links of the former site stay hidden (only the live links of d1 and d4)');
select is(public.seven_day_by_id(pg_temp.duty(1)) -> 'days' -> 0 -> 'links' -> 0 ->> 'live', 'true', 'SA of A: the one visible link of d1 is the live one');
select pg_temp.act(2);
select is(jsonb_array_length(public.seven_day_by_id(pg_temp.duty(2)) -> 'days' -> 0 -> 'links'), 1, 'SA of B: the former-site (A) link of d2 is hidden');
select pg_temp.act(5);
select is(jsonb_array_length(public.seven_day_by_id(pg_temp.duty(2)) -> 'days' -> 0 -> 'links'), 2, 'admin: sees the superseded link of the former site');
-- input
select is(pg_temp.st($$ select public.seven_day_page(null) $$), '22023', 'a null client without a guard is refused');
select is(pg_temp.st($$ select public.seven_day_page('other') $$), '22023', 'an unknown client is refused');
select is(pg_temp.st($$ select public.seven_day_page('mcdonalds', array['nope']) $$), '22023', 'an unknown status is refused');
select is(pg_temp.st($$ select public.seven_day_page('mcdonalds', null, null, null, null, null, false, -1, 25) $$), '22023', 'a negative offset is refused');
select is(pg_temp.st($$ select public.seven_day_page('mcdonalds', null, null, null, null, null, false, 0, 1001) $$), '22023', 'a limit over 1000 is refused');
select is(pg_temp.st($$ select public.seven_day_page('mcdonalds', null, null, null, null, null, false, 0, 1000) $$), 'ok', 'a limit of 1000 is accepted (FAILS IF the list cannot load: the app asks for it whole)');
-- by id
select is(pg_temp.st(format('select public.seven_day_by_id(%L)', pg_temp.duty(2))), 'ok', 'admin: by id of a day it can read');
select pg_temp.act(1);
select is(pg_temp.st(format('select public.seven_day_by_id(%L)', pg_temp.duty(2))), 'P0002', 'SA of A: by id of a day at B -> P0002');
select is(pg_temp.st(format('select public.seven_day_by_id(%L)', pg_temp.duty(3))), 'P0002', 'SA of A: by id of a Planet Sports day -> P0002');
select is(pg_temp.st($$ select public.seven_day_by_id('00000000-0000-4000-8000-000000000000') $$), 'P0002', 'a day that does not exist -> P0002');
select is(pg_temp.st($$ select public.seven_day_by_id(null) $$), '22023', 'a null id -> 22023');
select pg_temp.act(6);
select is(pg_temp.st(format('select public.seven_day_by_id(%L)', pg_temp.duty(1))), 'P0002', 'read-restricted admin: by id -> P0002');
-- pending count
select pg_temp.act(5);
select is(public.seven_day_pending_count(), 4, 'approver: 2 days + 2 advance requests for approval (both clients)');
select is(public.seven_day_pending_count('planet-sports'), 0, 'approver: nothing for approval at Planet Sports');
select pg_temp.act(1);
select is(public.seven_day_pending_count('mcdonalds'), 1, 'SA of A: the pending day of the own site (the overdue one); the Planet Sports ones are not theirs');
select pg_temp.act(2);
select is(public.seven_day_pending_count('mcdonalds'), 0, 'SA of B: nothing pending');
select pg_temp.act(7);
select is(public.seven_day_pending_count(), 0, 'view-only admin: not an approver, no badge');
select pg_temp.act(6);
select is(public.seven_day_pending_count(), 0, 'read-restricted admin: 0');
select pg_temp.act(3);
select is(public.seven_day_pending_count(), 0, 'supervisor-only: 0 (cannot act)');
select pg_temp.act(4);
select is(public.seven_day_pending_count(), 0, 'coverer: 0');
select pg_temp.act(11);
select is(public.seven_day_pending_count(), 0, 'guard: 0');
select is(pg_temp.st($$ select public.seven_day_pending_count('other') $$), '22023', 'an unknown client is refused');
reset role;

-- ===== LOOKUP (before activation: inactive) ========================================================================================
set local role authenticated;
select pg_temp.act(5);
select is(pg_temp.lu(21, '2027-01-10'), 'inactive:approved', 'not activated: every key is inactive (the legacy menu stays)');
reset role;

-- ===== ACTIVATE (service_role only) ================================================================================================
create function pg_temp.sact() returns text language plpgsql as $$ begin return coalesce(public.seven_day_activate()::text, 'null'); exception when others then return sqlstate; end $$;
grant execute on function pg_temp.sact() to public;
set local role authenticated;
select pg_temp.act(5);
select is(pg_temp.st('select public.seven_day_activate()'), '42501', 'authenticated (even an admin): no EXECUTE -> 42501');
reset role;
set local role anon;
select is(pg_temp.st('select public.seven_day_activate()'), '42501', 'anon: no EXECUTE -> 42501');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
-- replay-empty
reset role;
delete from public.payroll_periods;
set local role service_role;
select is(pg_temp.sact(), 'null', 'no payroll periods at all (a clean replay): null, nothing activated');
reset role;
select is((select active from public.seven_day_status()), false, 'replay-empty: the switch stays off');
-- periods exist but none covers today
insert into public.payroll_batches (id, batch_number, start_day, end_day, receive_hours_day, release_pay_day) values ('27300000-0000-4000-8000-0000000b0001', 9902, 1, 15, 16, 20);
insert into public.payroll_periods (period_code, start_date, end_date, batch_id, status) values ('PGTAP-SDR-OLD', '2020-01-01', '2020-01-15', '27300000-0000-4000-8000-0000000b0001', 'closed');
set local role service_role;
select is(pg_temp.sact(), 'P0002', 'periods exist but none covers today: raises (P0002)');
reset role;
select is((select active from public.seven_day_status()), false, 'no coverage: the switch stays off');
-- normal: two covering periods, the floor is the earlier start
insert into public.payroll_periods (period_code, start_date, end_date, batch_id, status) values
  ('PGTAP-SDR-C1', ((now() at time zone 'Asia/Manila')::date - 10), ((now() at time zone 'Asia/Manila')::date + 4), '27300000-0000-4000-8000-0000000b0001', 'open'),
  ('PGTAP-SDR-C2', ((now() at time zone 'Asia/Manila')::date - 3),  ((now() at time zone 'Asia/Manila')::date + 11), '27300000-0000-4000-8000-0000000b0001', 'open');
set local role service_role;
select is(pg_temp.sact(), ((now() at time zone 'Asia/Manila')::date - 10)::text, 'normal: activates and returns the earliest start of the covering periods');
reset role;
select is((select active::text || '/' || floor::text from public.seven_day_status()), 'true/' || ((now() at time zone 'Asia/Manila')::date - 10)::text, 'normal: the switch is on with that floor');
-- a second call keeps the floor even when an earlier covering period appears
insert into public.payroll_periods (period_code, start_date, end_date, batch_id, status) values ('PGTAP-SDR-C3', ((now() at time zone 'Asia/Manila')::date - 20), ((now() at time zone 'Asia/Manila')::date + 1), '27300000-0000-4000-8000-0000000b0001', 'open');
set local role service_role;
select is(pg_temp.sact(), ((now() at time zone 'Asia/Manila')::date - 10)::text, 'second call: the stored floor, not recomputed');
reset role;

-- ===== LOOKUP (activated: case / pre_floor / awaiting_sync) ========================================================================
create function pg_temp.fl() returns date language sql stable as $$ select ((now() at time zone 'Asia/Manila')::date - 10) $$;
grant execute on function pg_temp.fl() to public;
-- guard 25 has no other rows: a day at B dated after the floor (relative to today), so the lookups never meet a fixed fixture date
insert into public.employees (id, employee_type, status, linked_user_ids) values (pg_temp.e(25), 'guard', 'on_duty', '{}');
insert into public.seven_day_duties (id, guard_id, work_date, detachment_id, client_kind, shift, streak_start, streak_bounded, day_number, status, pending_since)
values (pg_temp.duty(16), pg_temp.e(25), pg_temp.fl() + 5, pg_temp.d(2), 'mcdonalds', 'DS', pg_temp.fl() - 1, true, 7, 'pending_sa', now());
set local role authenticated;
select pg_temp.act(5);
select is(pg_temp.lu(21, '2027-01-10'), 'case:approved', 'activated: a readable day is a case');
select is(pg_temp.lu(25, (pg_temp.fl() + 5)::text), 'case:pending_sa', 'activated: the admin reads the day at B that the SA of A cannot (so the SA answer below is the scope, not a missing row)');
select is(pg_temp.lu(25, (pg_temp.fl() - 1)::text), 'pre_floor:-', 'activated: no row and before the floor -> pre_floor');
select is(pg_temp.lu(25, (pg_temp.fl())::text), 'awaiting_sync:-', 'activated: no row on or after the floor -> awaiting_sync (reconcile has not made it yet)');
select pg_temp.act(1);
select is(pg_temp.lu(25, (pg_temp.fl() + 5)::text), 'awaiting_sync:-', 'SA of A: a day at B is not readable -> never a case (no leak of its status)');
select is(pg_temp.lu(21, '2027-01-10'), 'case:approved', 'SA of A: its own site''s day is a case');
select is((select count(*)::int from public.seven_day_lookup(jsonb_build_array(jsonb_build_object('guard_id', pg_temp.e(21), 'work_date', '2027-01-10'), jsonb_build_object('guard_id', pg_temp.e(21), 'work_date', '2027-01-10')))), 1, 'duplicate keys are folded');
select is(pg_temp.st($$ select * from public.seven_day_lookup(null) $$), '22023', 'null keys -> 22023');
select is(pg_temp.st($$ select * from public.seven_day_lookup('{"a":1}'::jsonb) $$), '22023', 'keys that are not an array -> 22023');
select is(pg_temp.st($$ select * from public.seven_day_lookup('[{"guard_id":"not-a-uuid","work_date":"2027-01-10"}]'::jsonb) $$), '22023', 'a bad uuid -> 22023');
select is(pg_temp.st($$ select * from public.seven_day_lookup('[{"guard_id":"00000000-0000-4000-8000-000000000001","work_date":"2027-13-45"}]'::jsonb) $$), '22023', 'a bad date -> 22023');
select is(pg_temp.st($$ select * from public.seven_day_lookup('[{"guard_id":"00000000-0000-4000-8000-000000000001"}]'::jsonb) $$), '22023', 'a key without a date -> 22023');
select is(pg_temp.st($$ select * from public.seven_day_lookup((select jsonb_agg(jsonb_build_object('guard_id', gen_random_uuid(), 'work_date', '2027-01-10')) from generate_series(1, 501))) $$), '22023', '501 keys -> 22023');
select is(pg_temp.st($$ select * from public.seven_day_lookup((select jsonb_agg(jsonb_build_object('guard_id', gen_random_uuid(), 'work_date', '2027-01-10')) from generate_series(1, 500))) $$), 'ok', '500 keys are accepted');
reset role;

-- ===== GRANTS (h28): explicit EXECUTE, INVOKER reads, pinned search_path =========================================================
select is((select string_agg(proname || ':' || has_function_privilege('authenticated', oid, 'EXECUTE') || has_function_privilege('anon', oid, 'EXECUTE') || has_function_privilege('service_role', oid, 'EXECUTE'), ',' order by proname)
             from pg_proc where pronamespace = 'public'::regnamespace and proname in ('seven_day_page', 'seven_day_lookup', 'seven_day_by_id', 'seven_day_pending_count', 'seven_day_groups_json', 'seven_day_submissions_json', 'seven_day_decisions_json', 'seven_day_viewer_is')),
          'seven_day_by_id:truefalsetrue,seven_day_decisions_json:truefalsetrue,seven_day_groups_json:truefalsetrue,seven_day_lookup:truefalsetrue,seven_day_page:truefalsetrue,seven_day_pending_count:truefalsetrue,seven_day_submissions_json:truefalsetrue,seven_day_viewer_is:truefalsetrue',
          'read routines: EXECUTE for authenticated + service_role, never anon');
select is((select has_function_privilege('authenticated', 'public.seven_day_activate()', 'EXECUTE')::text || has_function_privilege('anon', 'public.seven_day_activate()', 'EXECUTE')::text || has_function_privilege('service_role', 'public.seven_day_activate()', 'EXECUTE')::text),
          'falsefalsetrue', 'seven_day_activate: service_role only');
select is((select count(*)::int from pg_proc p, aclexplode(p.proacl) a where p.pronamespace = 'public'::regnamespace and a.grantee = 0 and p.proname in ('seven_day_page', 'seven_day_lookup', 'seven_day_by_id', 'seven_day_pending_count', 'seven_day_groups_json', 'seven_day_submissions_json', 'seven_day_decisions_json', 'seven_day_activate', 'seven_day_viewer_is')),
          0, 'no PUBLIC grant on any of the nine');
select is((select string_agg(proname || ':' || prosecdef::text, ',' order by proname) from pg_proc where pronamespace = 'public'::regnamespace and proname in ('seven_day_page', 'seven_day_lookup', 'seven_day_by_id', 'seven_day_pending_count', 'seven_day_groups_json', 'seven_day_submissions_json', 'seven_day_decisions_json', 'seven_day_activate', 'seven_day_viewer_is')),
          'seven_day_activate:true,seven_day_by_id:false,seven_day_decisions_json:false,seven_day_groups_json:false,seven_day_lookup:false,seven_day_page:false,seven_day_pending_count:false,seven_day_submissions_json:false,seven_day_viewer_is:true',
          'the read routines are SECURITY INVOKER (RLS decides); DEFINER only: activation, and the viewer flag (it asks the private identity helper)');
select is((select count(*)::int from pg_proc where pronamespace = 'public'::regnamespace and proname in ('seven_day_page', 'seven_day_lookup', 'seven_day_by_id', 'seven_day_pending_count', 'seven_day_groups_json', 'seven_day_submissions_json', 'seven_day_decisions_json', 'seven_day_activate', 'seven_day_viewer_is')
             and (proconfig is null or not ('search_path=""' = any (proconfig)))), 0, 'all nine pin search_path to empty');
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select is(pg_temp.st($$ select public.seven_day_page('mcdonalds') $$), '42501', 'anon: seven_day_page -> 42501');
select is(pg_temp.st($$ select public.seven_day_pending_count() $$), '42501', 'anon: seven_day_pending_count -> 42501');
reset role;

-- ===== REGISTRY ROWS ==================================================================================================================
select is((select string_agg(substr(key, 11), ',' order by key collate "C") from public.notification_registry where key like 'seven_day.%'),
          'advance_applied,advance_resubmitted,advance_submitted,approved,created,overdue,rejected,reopened,repeat,restored,resubmitted,returned,site_changed,submitted,upcoming,voided',
          'one registry row per notifiable event kind, and the day-6 notice');
select is((select count(*)::int from public.notification_registry where key like 'seven_day.%' and source = 'personal' and enabled = true and channels = '{in_app}'), 16, 'all 16 rows: personal, enabled, in-app only');
select is((select count(*)::int from public.notification_registry r, pg_constraint c
            where r.key like 'seven_day.%' and c.conrelid = 'public.seven_day_events'::regclass and c.contype = 'c' and pg_get_constraintdef(c.oid) like '%''' || substr(r.key, 11) || '''%'
              and pg_get_constraintdef(c.oid) like '%event = ANY%'), 15, 'every registry key but the day-6 one (read from the streak view, no event) is the name of a real seven_day_events.event');

-- ===== OWN: "is this mine?" is about the person, not the login (the flags follow seven_day_identity_conflict) ======================
-- login 14 reads: user 1 (submitter of duty 04 and advance A), 13 (decider of duty 20) and 14 are one employee; user 5 is somebody else
insert into auth.users (id, email, aud, role)
select pg_temp.u(n), 'pgtap-sdr-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(13, 14) n;
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['deployment'] where id in (pg_temp.u(13), pg_temp.u(14));
update public.employees set linked_user_ids = array[pg_temp.u(13), pg_temp.u(14)] where id = pg_temp.e(1);
insert into public.seven_day_decisions (id, submission_id, outcome, note, decided_by_login, decided_by_employee, decided_by_employee_set) values
  (pg_temp.dec(2), pg_temp.sub(2), 'approved', null, pg_temp.u(13), pg_temp.e(1), array[pg_temp.e(1)]);
insert into public.seven_day_duties (id, guard_id, work_date, detachment_id, client_kind, shift, streak_start, streak_bounded, day_number, status, current_submission_id, current_decision_id) values
  (pg_temp.duty(20), pg_temp.e(22), '2027-01-28', pg_temp.d(2), 'mcdonalds', 'DS', '2027-01-22', true, 7, 'approved', pg_temp.sub(2), pg_temp.dec(2));
-- the flag as the page returns it: of a day's current submission / decision, and of an advance request's current submission
create function pg_temp.own(p_duty int, p_part text default 'current_submission', p_flag text default 'viewer_is_submitter') returns text language sql stable as $$
  select coalesce((select dy -> p_part ->> p_flag from jsonb_array_elements(pg_temp.pg() -> 'groups') g, jsonb_array_elements(g -> 'days') dy
                    where dy ->> 'id' = pg_temp.duty(p_duty)::text), 'absent') $$;
create function pg_temp.ownd(p_duty int) returns text language sql stable as $$ select pg_temp.own(p_duty, 'current_decision', 'viewer_is_decider') $$;
create function pg_temp.owna(p_adv int) returns text language sql stable as $$
  select coalesce((select a -> 'current_submission' ->> 'viewer_is_submitter' from jsonb_array_elements(pg_temp.pg() -> 'advance') a where a ->> 'id' = pg_temp.adv(p_adv)::text), 'absent') $$;
create function pg_temp.approve(p_duty int) returns text language sql volatile as $$
  select pg_temp.st(format('select public.seven_day_decide(array[%L]::uuid[], array[%s], ''approved'', null)', pg_temp.duty(p_duty),
                           (select version from public.seven_day_duties where id = pg_temp.duty(p_duty)))) $$;
grant execute on function pg_temp.own(int, text, text), pg_temp.ownd(int), pg_temp.owna(int), pg_temp.approve(int) to public;
set local role authenticated;
select pg_temp.act(14);
select is(pg_temp.own(4), 'true', 'linked login of the submitter: the day reads as their own submission (FAILS IF the page only knows the login id)');
select is(pg_temp.owna(1), 'true', 'linked login of the submitter: the advance request reads as their own too');
select is(pg_temp.ownd(20), 'true', 'linked login of the decider: the approved day reads as their own decision (Reopen is another approver''s)');
select pg_temp.act(5);
select is(pg_temp.own(4) || ' ' || pg_temp.owna(1) || ' ' || pg_temp.ownd(20), 'false false false', 'another admin: neither the submission nor the decision is theirs');
select pg_temp.act(1);
select is(pg_temp.own(4), 'true', 'the submitter''s own login: true');
select pg_temp.act(13);
select is(pg_temp.ownd(20), 'true', 'the decider''s own login: true');
-- agreement: for login 14 the flag is true exactly where the decision is refused as their own (day 04 theirs, day 02 somebody else's)
select pg_temp.act(14);
select is(pg_temp.own(4) || ':' || pg_temp.approve(4), 'true:P0403', 'the page''s flag and the decision agree on the viewer''s own day');
select is(pg_temp.own(2) || ':' || pg_temp.approve(2), 'false:ok', 'the page''s flag and the decision agree on another person''s day');

-- ===== SETS: one read builds every group, so each row must carry its OWN submission, decision and links ===============================
-- here because the McDonalds page now holds several groups with different submissions and decisions, and four advance requests
-- two returned advance requests, each with its own decision (added here: every earlier check counts the two awaiting approval)
reset role;
insert into public.seven_day_submissions (id, reason_preset, reason_text, submitted_by_login, submitted_by_employee, submitted_by_employee_set, on_behalf, advance_request_id) values
  (pg_temp.sub(7), 'client_request', 'returned advance reason for site A', pg_temp.u(1), pg_temp.e(1), array[pg_temp.e(1)], false, pg_temp.adv(3)),
  (pg_temp.sub(8), 'client_request', 'returned advance reason for site B', pg_temp.u(2), pg_temp.e(2), array[pg_temp.e(2)], false, pg_temp.adv(4));
insert into public.seven_day_decisions (id, submission_id, outcome, note, decided_by_login, decided_by_employee, decided_by_employee_set) values
  (pg_temp.dec(3), pg_temp.sub(7), 'returned', 'returned advance of site A', pg_temp.u(5), null, '{}'),
  (pg_temp.dec(4), pg_temp.sub(8), 'returned', 'returned advance of site B', pg_temp.u(5), null, '{}');
insert into public.seven_day_advance_requests (id, guard_id, expected_date, expected_streak_start, detachment_id, client_kind, status, current_submission_id, current_decision_id) values
  (pg_temp.adv(3), pg_temp.e(21), '2027-01-19', '2027-01-13', pg_temp.d(1), 'mcdonalds', 'returned', pg_temp.sub(7), pg_temp.dec(3)),
  (pg_temp.adv(4), pg_temp.e(22), '2027-01-19', '2027-01-13', pg_temp.d(2), 'mcdonalds', 'returned', pg_temp.sub(8), pg_temp.dec(4));
set local role authenticated;
select pg_temp.act(5);
select is(
  (select jsonb_build_object(
            'days', (select jsonb_object_agg(dy ->> 'id', jsonb_build_array(dy -> 'current_submission' -> 'id', dy -> 'current_decision' -> 'id',
                       (select coalesce(jsonb_agg(jsonb_build_array(lk -> 'id', lk -> 'submission' -> 'id', lk -> 'decision' -> 'id') order by lk ->> 'id'), '[]'::jsonb)
                          from jsonb_array_elements(dy -> 'links') lk)))
                       from jsonb_array_elements(p.j -> 'groups') g, jsonb_array_elements(g -> 'days') dy),
            'advance', (select jsonb_object_agg(a ->> 'id', jsonb_build_array(a -> 'current_submission' -> 'id', a -> 'current_decision' -> 'id'))
                          from jsonb_array_elements(p.j -> 'advance') a))
     from (select pg_temp.pg() as j) p),
  (select jsonb_build_object(
            'days', (select jsonb_object_agg(d.id, jsonb_build_array(d.current_submission_id, d.current_decision_id,
                       (select coalesce(jsonb_agg(jsonb_build_array(l.id, l.submission_id, l.decision_id) order by l.id::text), '[]'::jsonb)
                          from public.seven_day_duty_links l where l.duty_id = d.id)))
                       from public.seven_day_duties d where d.client_kind = 'mcdonalds' and d.status <> 'void'),
            'advance', (select jsonb_object_agg(q.id, jsonb_build_array(q.current_submission_id, q.current_decision_id)) from public.seven_day_advance_requests q
                         where q.client_kind = 'mcdonalds' and q.status not in ('expired', 'used')))),
  'every day of a several-group page carries its own current submission, decision and links, and every advance request its own submission and decision');
reset role;

-- ===== ASKED (20270402100000): the object the pages read carries the reliever answer, null where none was given ====================
insert into public.seven_day_submissions (id, reason_preset, reason_text, submitted_by_login, submitted_by_employee, submitted_by_employee_set, on_behalf, reliever_asked) values
  (pg_temp.sub(9), 'no_reliever', 'a reason with its answer', pg_temp.u(1), pg_temp.e(1), array[pg_temp.e(1)], false, false);
set local role authenticated;
select pg_temp.act(5);
select is((select string_agg((submission_json ? 'reliever_asked')::text || ':' || coalesce(submission_json ->> 'reliever_asked', 'none'), ',' order by id)
  from public.seven_day_submissions_json(array[pg_temp.sub(1), pg_temp.sub(9)])), 'true:none,true:false', 'the submission object carries reliever_asked (FAILS IF the page never receives the answer)');
reset role;

-- ===== ADVANCE LIST CAP: 201 open requests of one site, only the first 200 are listed =============================================
-- last on purpose: the extra rows (a Planet Sports guard, d3) sit after every check that counts advance requests
insert into public.employees (id, employee_type, status, linked_user_ids, full_name, guard_code) values (pg_temp.e(26), 'guard', 'on_duty', '{}', 'Sdr Echo', 'SDR-26');
insert into public.seven_day_submissions (id, reason_preset, reason_text, submitted_by_login, submitted_by_employee, submitted_by_employee_set, on_behalf, advance_request_id)
select pg_temp.sub(100 + n), 'client_request', 'cap fixture ' || n, pg_temp.u(1), pg_temp.e(1), array[pg_temp.e(1)], false, pg_temp.adv(100 + n) from generate_series(1, 201) n;
insert into public.seven_day_advance_requests (id, guard_id, expected_date, expected_streak_start, detachment_id, client_kind, status, current_submission_id)
select pg_temp.adv(100 + n), pg_temp.e(26), date '2027-03-01' + n, date '2027-03-01' + n - 6, pg_temp.d(3), 'planet-sports', 'for_approval', pg_temp.sub(100 + n) from generate_series(1, 201) n;
set local role authenticated;
select pg_temp.act(5);
select is((pg_temp.pg('planet-sports') ->> 'advance_total')::int, 201, 'admin: advance_total counts all 201 open advance requests (FAILS IF advance_total counts the capped list)');
select is(jsonb_array_length(pg_temp.pg('planet-sports') -> 'advance'), 200, 'admin: the advance list is cut at 200 (FAILS IF the cap is dropped or lowered)');
reset role;

select * from finish();
rollback;
