-- Proof for the 7th-Day Duty write routines (migration 20270221100100_seven_day_duty_rpcs.sql), executed as the REAL session role (`set local role authenticated` +
-- request.jwt.claims). Run by `supabase test db`. Everything rolls back; synthetic fixtures only (.invalid addresses, fixed UUIDs).
--
-- What each block catches (the production failure):
--   INACTIVE   a write before activation changing state.
--   SUBMIT     an SA justifying days at another site, a supervisor-only login or a view-only admin submitting, a stale version overwriting a newer state, mixed guards / streaks in one
--              justification, malformed input reaching the tables, an ambiguous login (two employees) submitting.
--   DECIDE     the SA's own justification approved by their second login (linked_user_ids), by an alias of a DIFFERENT employee that shares the submitter's login (primary on E1,
--              alias on E2: the submitter's single picked employee would miss it), or by the submitter themself acting as an unlinked admin; a view-only admin or an SA deciding;
--              a return / reject without a note; one decision per distinct submission.
--   LIFECYCLE  return then resubmit then approve keeps every superseded link with its decision.
--   REOPEN     approved / rejected back to for_approval only by another approver than the original decider and the submitter, with a note; old link superseded, new link same submission.
--   ADVANCE    day-5/6 requests derived from the real streak data: wrong streak, stale latest day, old day, duplicate; resubmit of a returned request; the same identity rules on decide.
--   ADVANCE-LEAK  a caller with no scope over the guard learning from the error code whether that guard has a current streak, its latest work date or its length: every refusal
--              for an out-of-scope caller is the one identical 42501 'Not allowed', whatever the guard's streak state.
--   CHANGE     (20270330100000) a reason that still waits cannot be corrected, or changing it loses the old one; someone who may not file there, or a decided day, gets rewritten; an
--              approver approves words they never read (an old version), or approves the reason they wrote themself.
--   ASKED      (20270402100000) the Yes / No after "No reliever available" being lost or stored as No, an answer landing on another reason, an already-open old page (no
--              answer) being refused, or the new signatures coming back open to anon / beside the old ones.
-- Users: 1 SA of A (primary on e1) · 2 SA of B · 3 supervisor-only of A · 4 admin linked to no employee · 5 admin (e5) · 6 admin whose login is an ALIAS of e1 (the SA's second login) ·
--        7 view-only admin · 8 SA with an AMBIGUOUS login (alias of two employees) · 9 SA (primary e9, alias of e9b) · 10 admin, primary login of e9b · 11 inactive SA ·
--        12 admin with an AMBIGUOUS login · 13 SA with an employee row but NO detachment assignment (no submit scope anywhere). The two-session race is a sql-arms spec.
begin;
create extension if not exists pgtap with schema extensions;
select plan(222);

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('27200000-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.e(n int) returns uuid language sql immutable as $$ select ('27200000-0000-4000-8000-0000000b' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.d(n int) returns uuid language sql immutable as $$ select ('27200000-0000-4000-8000-0000000d' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.dut(n int) returns uuid language sql immutable as $$ select ('27200000-0000-4000-8000-000000dd' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.act(n int) returns void language plpgsql as $$
begin perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(n), 'role', 'authenticated')::text, true); end $$;
create function pg_temp.st(p_sql text) returns text language plpgsql as $$ begin execute p_sql; return 'ok'; exception when others then return sqlstate; end $$;
create function pg_temp.ids(p int[]) returns uuid[] language sql immutable as $$ select array(select pg_temp.dut(x) from unnest(p) with ordinality t(x, o) order by o) $$;
-- calls: the SQLSTATE or 'ok'
create function pg_temp.sub(p int[], v int[], preset text default 'emergency', txt text default 'a valid justification') returns text language plpgsql as $$
begin perform * from public.seven_day_submit(pg_temp.ids(p), v, preset, txt); return 'ok'; exception when others then return sqlstate; end $$;
create function pg_temp.dec(p int[], v int[], o text, note text default null) returns text language plpgsql as $$
begin perform * from public.seven_day_decide(pg_temp.ids(p), v, o, note); return 'ok'; exception when others then return sqlstate; end $$;
create function pg_temp.asub(g int, latest date, preset text default 'client_request', txt text default 'a valid advance reason') returns text language plpgsql as $$
begin perform * from public.seven_day_advance_submit(pg_temp.e(g), latest, preset, txt); return 'ok'; exception when others then return sqlstate; end $$;
-- the SQLSTATE and message together: the out-of-scope refusals must be indistinguishable
create function pg_temp.asubm(g int, latest date) returns text language plpgsql as $$
begin perform * from public.seven_day_advance_submit(pg_temp.e(g), latest, 'client_request', 'a valid advance reason'); return 'ok'; exception when others then return sqlstate || ':' || sqlerrm; end $$;
-- state readers run as the table owner (the session role has no read on some of this)
create function pg_temp.sta(n int) returns text language sql stable security definer as $$ select status || ':' || version from public.seven_day_duties where id = pg_temp.dut(n) $$;
create function pg_temp.cnt(p_sql text) returns bigint language plpgsql security definer as $$ declare v bigint; begin execute p_sql into v; return v; end $$;
create function pg_temp.req(g int) returns uuid language sql stable security definer as $$
  select id from public.seven_day_advance_requests where guard_id = pg_temp.e(g) and status not in ('expired', 'used') order by created_at desc limit 1 $$;
create function pg_temp.rv(g int) returns text language sql stable security definer as $$ select status || ':' || version from public.seven_day_advance_requests where id = pg_temp.req(g) $$;
create function pg_temp.ares(g int, v int, preset text default 'emergency', txt text default 'a valid advance reason') returns text language plpgsql as $$
begin perform * from public.seven_day_advance_resubmit(pg_temp.req(g), v, preset, txt); return 'ok'; exception when others then return sqlstate; end $$;
create function pg_temp.adec(g int, v int, o text, note text default null) returns text language plpgsql as $$
begin perform * from public.seven_day_advance_decide(pg_temp.req(g), v, o, note); return 'ok'; exception when others then return sqlstate; end $$;
grant execute on function pg_temp.u(int), pg_temp.e(int), pg_temp.d(int), pg_temp.dut(int), pg_temp.act(int), pg_temp.st(text), pg_temp.ids(int[]),
  pg_temp.sub(int[], int[], text, text), pg_temp.dec(int[], int[], text, text), pg_temp.asub(int, date, text, text), pg_temp.asubm(int, date), pg_temp.sta(int), pg_temp.cnt(text), pg_temp.req(int),
  pg_temp.rv(int), pg_temp.ares(int, int, text, text), pg_temp.adec(int, int, text, text) to public;

-- ---- fixtures ---------------------------------------------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role)
select pg_temp.u(n), 'pgtap-sdw-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 13) n;
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['sa','supervisor'], status = 'active' where id in (pg_temp.u(1), pg_temp.u(2), pg_temp.u(8), pg_temp.u(9), pg_temp.u(13));
update public.profiles set roles = array['supervisor'], status = 'active' where id = pg_temp.u(3);
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['deployment'] where id in (pg_temp.u(4), pg_temp.u(5), pg_temp.u(6), pg_temp.u(10), pg_temp.u(12));
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['operations'] where id = pg_temp.u(7);
update public.profiles set roles = array['sa','supervisor'], status = 'inactive' where id = pg_temp.u(11);
delete from public.admin_section_restrictions where section_key = 'reports-sa' and classification in ('deployment', 'operations');
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('operations', 'reports-sa', 'write');
insert into public.clients (id, name) values ('27200000-0000-4000-8000-0000000c0001', 'McDonalds'), ('27200000-0000-4000-8000-0000000c0002', 'pgTAP Other Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  (pg_temp.d(1), 'pgTAP SDW A', 'NCR', 'Pgtap City', '27200000-0000-4000-8000-0000000c0001', '2025-01-01'),
  (pg_temp.d(2), 'pgTAP SDW B', 'NCR', 'Pgtap City', '27200000-0000-4000-8000-0000000c0001', '2025-01-01'),
  (pg_temp.d(3), 'pgTAP SDW C', 'NCR', 'Pgtap City', '27200000-0000-4000-8000-0000000c0002', '2025-01-01');
-- triggers off for the employee rows only: the ambiguous-login fixtures (one login on two employees) are exactly what employees_one_holder_per_account forbids going forward;
-- legacy rows like them exist, and the routines must refuse them
set local session_replication_role = replica;
insert into public.employees (id, employee_type, status, user_id, linked_user_ids) values
  (pg_temp.e(1), 'sa', 'on_duty', pg_temp.u(1), array[pg_temp.u(6)]),
  (pg_temp.e(2), 'sa', 'on_duty', pg_temp.u(2), '{}'),
  (pg_temp.e(3), 'supervisor', 'on_duty', pg_temp.u(3), '{}'),
  (pg_temp.e(5), 'supervisor', 'on_duty', pg_temp.u(5), '{}'),
  (pg_temp.e(81), 'supervisor', 'on_duty', null, array[pg_temp.u(8)]),
  (pg_temp.e(82), 'supervisor', 'on_duty', null, array[pg_temp.u(8)]),
  (pg_temp.e(9), 'supervisor', 'on_duty', pg_temp.u(9), '{}'),
  (pg_temp.e(91), 'supervisor', 'on_duty', pg_temp.u(10), array[pg_temp.u(9)]),
  (pg_temp.e(11), 'supervisor', 'on_duty', pg_temp.u(11), '{}'),
  (pg_temp.e(151), 'supervisor', 'on_duty', null, array[pg_temp.u(12)]),
  (pg_temp.e(152), 'supervisor', 'on_duty', null, array[pg_temp.u(12)]),
  (pg_temp.e(13), 'sa', 'on_duty', pg_temp.u(13), '{}');
set local session_replication_role = origin;
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  (pg_temp.d(1), pg_temp.e(1), 'Security Assistant'), (pg_temp.d(2), pg_temp.e(2), 'Security Assistant'),
  (pg_temp.d(1), pg_temp.e(3), 'Detachment Commander'), (pg_temp.d(1), pg_temp.e(81), 'Detachment Commander'), (pg_temp.d(1), pg_temp.e(82), 'Detachment Commander'),
  (pg_temp.d(1), pg_temp.e(9), 'Detachment Commander'), (pg_temp.d(1), pg_temp.e(11), 'Detachment Commander');
-- guards: 21..23 share a streak (days 7, 8, 9 on 01-10..12), 24 another guard, 25 another streak of guard 21's twin, 10..40 single-day cases, 60..67 advance cases
insert into public.employees (id, employee_type, status, linked_user_ids) select pg_temp.e(n), 'guard', 'on_duty', '{}'::uuid[] from generate_series(21, 70) n;
insert into public.employees (id, employee_type, status, linked_user_ids) select pg_temp.e(100 + n), 'guard', 'on_duty', '{}'::uuid[] from generate_series(10, 40) n;
-- duties 1..3: guard 21, days 01-10..12 of one streak at A. 4: guard 22 (another guard). 5: guard 21, another streak. 6: guard 23 at B. 10..40: one day each, own guard, at A.
insert into public.seven_day_duties (id, guard_id, work_date, detachment_id, client_kind, shift, streak_start, streak_bounded, day_number, status, pending_since) values
  (pg_temp.dut(1), pg_temp.e(21), '2027-01-10', pg_temp.d(1), 'mcdonalds', 'DS', '2027-01-04', true, 7, 'pending_sa', now()),
  (pg_temp.dut(2), pg_temp.e(21), '2027-01-11', pg_temp.d(1), 'mcdonalds', 'DS', '2027-01-04', true, 8, 'pending_sa', now()),
  (pg_temp.dut(3), pg_temp.e(21), '2027-01-12', pg_temp.d(1), 'mcdonalds', 'DS', '2027-01-04', true, 9, 'pending_sa', now()),
  (pg_temp.dut(4), pg_temp.e(22), '2027-01-10', pg_temp.d(1), 'mcdonalds', 'DS', '2027-01-04', true, 7, 'pending_sa', now()),
  (pg_temp.dut(5), pg_temp.e(21), '2027-01-20', pg_temp.d(1), 'mcdonalds', 'DS', '2027-01-14', true, 7, 'pending_sa', now()),
  (pg_temp.dut(6), pg_temp.e(23), '2027-01-10', pg_temp.d(2), 'mcdonalds', 'DS', '2027-01-04', true, 7, 'pending_sa', now());
insert into public.seven_day_duties (id, guard_id, work_date, detachment_id, client_kind, shift, streak_start, streak_bounded, day_number, status, pending_since)
select pg_temp.dut(n), pg_temp.e(100 + n), '2027-01-10', pg_temp.d(1), 'mcdonalds', 'DS', '2027-01-04', true, 7, 'pending_sa', now() from generate_series(10, 40) n;
-- streak data for the advance cases (ends today, PHT): guard 60 six days, 61 four, 62 seven, 63 five but ending three days ago, 65 / 66 / 67 five; 64 none
set local session_replication_role = replica;
insert into public.dtr_entries (guard_id, detachment_id, work_date, status)
select pg_temp.e(g), pg_temp.d(1), ((now() at time zone 'Asia/Manila')::date - o), 'present'
  from (values (60, 0, 5), (61, 0, 3), (62, 0, 6), (63, 3, 7), (65, 0, 4), (66, 0, 4), (67, 0, 4), (69, 0, 4), (70, 0, 4)) v(g, a, b), generate_series(v.a, v.b) o;
-- guard 68: a valid five-day streak at a detachment of a client the feature does not cover
insert into public.dtr_entries (guard_id, detachment_id, work_date, status)
select pg_temp.e(68), pg_temp.d(3), ((now() at time zone 'Asia/Manila')::date - o), 'present' from generate_series(0, 4) o;
set local session_replication_role = origin;
refresh materialized view public.v_dtr_consecutive_streaks;

-- ===== INACTIVE: before activation nothing is written =============================================================================
set local role authenticated;
select pg_temp.act(1);
select is(pg_temp.sub(array[10], array[1]), '42501', 'not active yet: a submit is refused (42501)');
select pg_temp.act(5);
select is(pg_temp.dec(array[10], array[1], 'approved'), '42501', 'not active yet: a decide is refused');
select pg_temp.act(1);
select is(pg_temp.asub(60, (now() at time zone 'Asia/Manila')::date), '42501', 'not active yet: an advance submit is refused');
select is(pg_temp.sta(10), 'pending_sa:1', 'not active yet: the day is untouched');
reset role;
update public.seven_day_control set activated_at = now(), floor = '2026-12-01';
set local role authenticated;

-- ===== SUBMIT ==================================================================================================================
select pg_temp.act(1);
select is(pg_temp.sub(array[10], array[1]), 'ok', 'SA of A submits a day at A');
select is(pg_temp.sta(10), 'for_approval:2', 'the day is for_approval, version +1');
select is(pg_temp.cnt($$select count(*) from public.seven_day_duty_links where duty_id = '27200000-0000-4000-8000-000000dd0010' and superseded_at is null and decision_id is null$$), 1::bigint, 'one live link without a decision');
select is(pg_temp.cnt($$select count(*) from public.seven_day_submissions s join public.seven_day_duties d on d.current_submission_id = s.id
  where d.id = '27200000-0000-4000-8000-000000dd0010' and s.submitted_by_login = '27200000-0000-4000-8000-0000000a0001' and s.submitted_by_employee = '27200000-0000-4000-8000-0000000b0001'
    and s.submitted_by_employee_set = array['27200000-0000-4000-8000-0000000b0001']::uuid[] and not s.on_behalf$$), 1::bigint, 'the submission stores the login, the employee and the employee set');
select is(pg_temp.cnt($$select count(*) from public.seven_day_events where duty_id = '27200000-0000-4000-8000-000000dd0010' and event = 'submitted' and to_status = 'for_approval'$$), 1::bigint, 'a submitted event');
select is(pg_temp.sub(array[10], array[1]), 'P0409', 'a second submit with the old version is stale (P0409)');
select is(pg_temp.sub(array[10], array[3]), 'P0409', 'a change of a waiting reason with a version that is not the day''s own is P0409');
select is(pg_temp.sub(array[11], array[5]), 'P0409', 'a wrong version is P0409');
select is(pg_temp.sta(11), 'pending_sa:1', 'a refused submit changes nothing');
select is(pg_temp.sub(array[6], array[1]), '42501', 'SA of A: a day at site B is refused (42501)');
select pg_temp.act(2);
select is(pg_temp.sub(array[11], array[1]), '42501', 'SA of B: a day at site A is refused');
select pg_temp.act(3);
select is(pg_temp.sub(array[11], array[1]), '42501', 'supervisor-only: refused');
select pg_temp.act(7);
select is(pg_temp.sub(array[11], array[1]), '42501', 'view-only admin: refused');
select pg_temp.act(11);
select is(pg_temp.sub(array[11], array[1]), '42501', 'inactive SA: refused');
select pg_temp.act(8);
select is(pg_temp.sub(array[11], array[1]), '42501', 'ambiguous login (alias of two employees): refused on submit');
select set_config('request.jwt.claims', '{}', true);
select is(pg_temp.sub(array[11], array[1]), '42501', 'no login: refused');
select pg_temp.act(4);
select is(pg_temp.sub(array[12], array[1]), 'ok', 'admin (view + edit, linked to no employee) submits on behalf');
select is(pg_temp.cnt($$select count(*) from public.seven_day_submissions s join public.seven_day_duties d on d.current_submission_id = s.id
  where d.id = '27200000-0000-4000-8000-000000dd0012' and s.on_behalf and s.submitted_by_employee is null and s.submitted_by_employee_set = '{}'$$), 1::bigint, 'on_behalf, no employee, empty set');
select pg_temp.act(1);
-- input validation (22023); the same SA, every case
select is(pg_temp.st($$select * from public.seven_day_submit(null, array[1], 'emergency', 'a valid justification')$$), '22023', 'null ids -> 22023');
select is(pg_temp.st($$select * from public.seven_day_submit(array['27200000-0000-4000-8000-000000dd0013']::uuid[], null, 'emergency', 'a valid justification')$$), '22023', 'null versions -> 22023');
select is(pg_temp.st($$select * from public.seven_day_submit(array['27200000-0000-4000-8000-000000dd0013', null]::uuid[], array[1, 1], 'emergency', 'a valid justification')$$), '22023', 'a null id element -> 22023');
select is(pg_temp.st($$select * from public.seven_day_submit(array['27200000-0000-4000-8000-000000dd0013']::uuid[], array[null]::int[], 'emergency', 'a valid justification')$$), '22023', 'a null version element -> 22023');
select is(pg_temp.st($$select * from public.seven_day_submit(array['27200000-0000-4000-8000-000000dd0013']::uuid[], array[1, 1], 'emergency', 'a valid justification')$$), '22023', 'mismatched lengths -> 22023');
select is(pg_temp.st($$select * from public.seven_day_submit('{}'::uuid[], '{}'::int[], 'emergency', 'a valid justification')$$), '22023', 'an empty selection -> 22023');
select is(pg_temp.st($$select * from public.seven_day_submit(array(select gen_random_uuid() from generate_series(1, 101)), array(select 1 from generate_series(1, 101)), 'emergency', 'a valid justification')$$), '22023', 'more than 100 days -> 22023');
select is(pg_temp.st($$select * from public.seven_day_submit(array['27200000-0000-4000-8000-000000dd0013', '27200000-0000-4000-8000-000000dd0013']::uuid[], array[1, 1], 'emergency', 'a valid justification')$$), '22023', 'a duplicate id -> 22023');
select is(pg_temp.sub(array[1, 4], array[1, 1]), '22023', 'two guards in one justification -> 22023');
select is(pg_temp.sub(array[1, 5], array[1, 1]), '22023', 'two streaks of one guard in one justification -> 22023');
select is(pg_temp.sub(array[13], array[1], 'emergency', 'too short'), '22023', 'a reason under 10 characters -> 22023');
select is(pg_temp.sub(array[13], array[1], 'emergency', repeat('x', 1001)), '22023', 'a reason over 1000 characters -> 22023');
select is(pg_temp.sub(array[13], array[1], 'holiday', 'a valid justification'), '22023', 'a preset outside the list -> 22023');
select is(pg_temp.sub(array[13], array[1], null, 'a valid justification'), '22023', 'a null preset -> 22023');
select is(pg_temp.st($$select * from public.seven_day_submit(array[gen_random_uuid()], array[1], 'emergency', 'a valid justification')$$), 'P0002', 'an unknown day -> P0002');
select is(pg_temp.sta(13), 'pending_sa:1', 'no refused call wrote anything');

-- ===== DECIDE ==================================================================================================================
-- day 10 (submitted by u1, e1). u4 submitted day 12 on behalf.
select pg_temp.act(1);
select is(pg_temp.dec(array[10], array[2], 'approved'), '42501', 'SA: cannot decide');
select pg_temp.act(7);
select is(pg_temp.dec(array[10], array[2], 'approved'), '42501', 'view-only admin: cannot decide');
select pg_temp.act(12);
select is(pg_temp.dec(array[10], array[2], 'approved'), '42501', 'admin with an AMBIGUOUS login: refused');
select pg_temp.act(5);
select is(pg_temp.dec(array[11], array[1], 'approved'), 'P0409', 'a day that is not for_approval -> P0409');
select is(pg_temp.dec(array[10], array[1], 'approved'), 'P0409', 'a stale version -> P0409');
-- an array that does not start at 1 looks up NULL: `<>` let a changed day through
select is(pg_temp.dec(array[10], '[0:0]={1}'::int[], 'approved'), 'P0409', 'decide: a stale version in an array that does not start at 1 is P0409');
select is(pg_temp.dec(array[10], array[2], 'returned'), '22023', 'a return without a note -> 22023');
select is(pg_temp.dec(array[10], array[2], 'rejected', 'short'), '22023', 'a rejection note under 10 characters -> 22023');
select is(pg_temp.dec(array[10], array[2], 'maybe'), '22023', 'an unknown outcome -> 22023');
select is(pg_temp.st($$select * from public.seven_day_decide(array['27200000-0000-4000-8000-000000dd0010']::uuid[], array[null]::int[], 'approved', null)$$), '22023', 'a null version -> 22023');
select is(pg_temp.st($$select * from public.seven_day_decide(array[gen_random_uuid()], array[1], 'approved', null)$$), 'P0002', 'an unknown day -> P0002');
select is(pg_temp.sta(10), 'for_approval:2', 'no refused decide changed the day');
select is(pg_temp.cnt($$select count(*) from public.seven_day_decisions$$), 0::bigint, 'no refused decide left a decision row');
select is(pg_temp.dec(array[10], array[2], 'approved'), 'ok', 'an approver (admin with employee e5) approves');
select is(pg_temp.sta(10), 'approved:3', 'the day is approved, version +1');
select is(pg_temp.cnt($$select count(*) from public.seven_day_duty_links l join public.seven_day_decisions c on c.id = l.decision_id
  where l.duty_id = '27200000-0000-4000-8000-000000dd0010' and l.superseded_at is null and c.outcome = 'approved' and c.decided_by_employee = '27200000-0000-4000-8000-0000000b0005'$$), 1::bigint, 'the live link carries the approval');
select is(pg_temp.cnt($$select count(*) from public.seven_day_duties d where d.id = '27200000-0000-4000-8000-000000dd0010' and d.current_decision_id is not null and d.pending_since is null$$), 1::bigint, 'the day points at its decision');
select is(pg_temp.dec(array[10], array[3], 'approved'), 'P0409', 'deciding an approved day again -> P0409');
-- self-decision: the SA's second login (alias of e1), for approve / return / reject
select pg_temp.act(1);
select is(pg_temp.sub(array[14, 15, 16], array[1, 1, 1]), '22023', 'unrelated guards cannot share one submission (setup guard)');
select is(pg_temp.sub(array[14], array[1]), 'ok', 'setup: u1 submits day 14');
select is(pg_temp.sub(array[15], array[1]), 'ok', 'setup: u1 submits day 15');
select is(pg_temp.sub(array[16], array[1]), 'ok', 'setup: u1 submits day 16');
select pg_temp.act(6);
select is(pg_temp.dec(array[14], array[2], 'approved'), 'P0403', 'the SA''s linked second login cannot approve (P0403)');
select is(pg_temp.dec(array[15], array[2], 'returned', 'sent back by the second login'), 'P0403', 'the SA''s linked second login cannot return');
select is(pg_temp.dec(array[16], array[2], 'rejected', 'rejected by the second login'), 'P0403', 'the SA''s linked second login cannot reject');
select is(pg_temp.sta(14) || '|' || pg_temp.sta(15) || '|' || pg_temp.sta(16), 'for_approval:2|for_approval:2|for_approval:2', 'the refused decisions changed nothing');
-- primary on E1, alias on E2: u9 (primary of e9) is also an alias of e91, whose primary login is the admin u10
select pg_temp.act(9);
select is(pg_temp.sub(array[17], array[1]), 'ok', 'setup: u9 (primary of e9, alias of e91) submits day 17');
select is(pg_temp.cnt($$select count(*) from public.seven_day_submissions s join public.seven_day_duties d on d.current_submission_id = s.id
  where d.id = '27200000-0000-4000-8000-000000dd0017' and s.submitted_by_employee = '27200000-0000-4000-8000-0000000b0009'
    and s.submitted_by_employee_set @> array['27200000-0000-4000-8000-0000000b0009', '27200000-0000-4000-8000-0000000b0091']::uuid[]$$), 1::bigint, 'the picked employee is e9 but the stored set holds both');
select pg_temp.act(10);
select is(pg_temp.dec(array[17], array[2], 'approved'), 'P0403', 'primary on E1 / alias on E2: the admin who is E2''s own login cannot approve (the picked employee alone would miss it)');
-- an unlinked admin who did not submit may decide; one who submitted on behalf may not
select pg_temp.act(4);
select is(pg_temp.dec(array[14], array[2], 'returned', 'needs the post details first'), 'ok', 'an admin linked to no employee, who did not submit, may decide');
select is(pg_temp.dec(array[12], array[2], 'approved'), 'P0403', 'the same admin cannot decide what they submitted on behalf (login comparison)');
select pg_temp.act(5);
select is(pg_temp.dec(array[12], array[2], 'approved'), 'ok', 'another approver decides the on-behalf submission');
select is(pg_temp.dec(array[15], array[2], 'rejected', 'not a valid reason at all'), 'ok', 'a reject with a note works');
select is(pg_temp.sta(15), 'rejected:3', 'rejected');
select is(pg_temp.sta(14), 'returned:3', 'a returned day');
select is(pg_temp.cnt($$select count(*) from public.seven_day_duties where id = '27200000-0000-4000-8000-000000dd0014' and pending_since is not null$$), 1::bigint, 'a return restarts pending_since');

-- ===== LIFECYCLE: return -> resubmit -> approve ====================================================================================
select pg_temp.act(1);
select is(pg_temp.sub(array[14], array[3], 'client_request', 'post details added as asked'), 'ok', 'the SA resubmits the returned day');
select is(pg_temp.sta(14), 'for_approval:4', 'back to for_approval');
select is(pg_temp.cnt($$select count(*) from public.seven_day_duty_links where duty_id = '27200000-0000-4000-8000-000000dd0014' and superseded_reason = 'resubmitted' and decision_id is not null$$), 1::bigint, 'the old link is superseded as resubmitted and keeps its return decision');
select is(pg_temp.cnt($$select count(*) from public.seven_day_duty_links where duty_id = '27200000-0000-4000-8000-000000dd0014' and superseded_at is null and decision_id is null$$), 1::bigint, 'one new live link');
select is(pg_temp.cnt($$select count(*) from public.seven_day_events where duty_id = '27200000-0000-4000-8000-000000dd0014' and event = 'resubmitted'$$), 1::bigint, 'a resubmitted event');
select pg_temp.act(5);
select is(pg_temp.dec(array[14], array[4], 'approved'), 'ok', 'the approver approves after the resubmit');
select is(pg_temp.cnt($$select count(*) from public.seven_day_duty_links where duty_id = '27200000-0000-4000-8000-000000dd0014'$$), 2::bigint, 'both links are kept');

-- ===== several days: one submission, one decision per distinct submission ====================================================================
select pg_temp.act(1);
select is(pg_temp.sub(array[1, 2], array[1, 1]), 'ok', 'submit days 1 and 2 together');
select is(pg_temp.sub(array[3], array[1], 'other', 'the third day, with its own reason'), 'ok', 'submit day 3 separately');
select is(pg_temp.cnt($$select count(distinct submission_id) from public.seven_day_duty_links where duty_id in ('27200000-0000-4000-8000-000000dd0001', '27200000-0000-4000-8000-000000dd0002')$$), 1::bigint, 'days 1 and 2 share one submission');
select pg_temp.act(5);
select is(pg_temp.dec(array[1, 2, 3], array[2, 2, 2], 'approved'), 'ok', 'one decide covers all three days');
select is(pg_temp.cnt($$select count(distinct c.id) from public.seven_day_decisions c join public.seven_day_duty_links l on l.decision_id = c.id
  where l.duty_id in ('27200000-0000-4000-8000-000000dd0001', '27200000-0000-4000-8000-000000dd0002', '27200000-0000-4000-8000-000000dd0003')$$), 2::bigint, 'two decisions: one per distinct submission');

-- ===== REOPEN ==================================================================================================================
select pg_temp.act(1);
select is(pg_temp.sub(array[20], array[1]), 'ok', 'setup: day 20 submitted');
select is(pg_temp.sub(array[21], array[1]), 'ok', 'setup: day 21 submitted');
select pg_temp.act(5);
select is(pg_temp.dec(array[20], array[2], 'approved'), 'ok', 'setup: day 20 approved by u5');
select is(pg_temp.dec(array[21], array[2], 'rejected', 'this reason does not hold up'), 'ok', 'setup: day 21 rejected by u5');
select is(pg_temp.dec(array[20], array[3], 'reopen', 'the client withdrew the request'), 'P0403', 'the original decider cannot reopen');
select pg_temp.act(6);
select is(pg_temp.dec(array[20], array[3], 'reopen', 'the client withdrew the request'), 'P0403', 'the submitter''s second login cannot reopen');
select pg_temp.act(1);
select is(pg_temp.dec(array[20], array[3], 'reopen', 'the client withdrew the request'), '42501', 'an SA cannot reopen');
select pg_temp.act(4);
select is(pg_temp.dec(array[20], array[3], 'reopen'), '22023', 'a reopen without a note -> 22023');
select is(pg_temp.dec(array[20], array[2], 'reopen', 'the client withdrew the request'), 'P0409', 'a reopen with a stale version -> P0409');
select is(pg_temp.dec(array[10], array[3], 'reopen', 'the client withdrew the request'), 'ok', 'a different approver reopens an approved day');
select is(pg_temp.sta(10), 'for_approval:4', 'reopened: back to for_approval');
select is(pg_temp.dec(array[20], array[3], 'reopen', 'the client withdrew the request'), 'ok', 'a different approver reopens (day 20)');
select is(pg_temp.dec(array[21], array[3], 'reopen', 'new evidence arrived today'), 'ok', 'a rejected day can be reopened too');
select is(pg_temp.cnt($$select count(*) from public.seven_day_duty_links l join public.seven_day_decisions c on c.id = l.decision_id
  where l.duty_id = '27200000-0000-4000-8000-000000dd0020' and l.superseded_reason = 'reopened' and c.outcome = 'approved'$$), 1::bigint, 'the old link is superseded as reopened and keeps its approval');
select is(pg_temp.cnt($$select count(*) from public.seven_day_duty_links n join public.seven_day_duty_links o on o.duty_id = n.duty_id and o.superseded_reason = 'reopened'
  where n.duty_id = '27200000-0000-4000-8000-000000dd0020' and n.superseded_at is null and n.decision_id is null and n.submission_id = o.submission_id$$), 1::bigint, 'the new live link carries the same submission and no decision');
select is(pg_temp.cnt($$select count(*) from public.seven_day_duties where id = '27200000-0000-4000-8000-000000dd0020' and current_decision_id is null and current_submission_id is not null$$), 1::bigint, 'the day keeps its submission and has no current decision');
select is(pg_temp.cnt($$select count(*) from public.seven_day_decisions where outcome = 'reopened' and note = 'the client withdrew the request'$$), 2::bigint, 'the reopen notes are stored as decisions');
select is(pg_temp.cnt($$select count(*) from public.seven_day_events where event = 'reopened' and decision_id is not null$$), 3::bigint, 'a reopened event per day');
select pg_temp.act(5);
select is(pg_temp.dec(array[20], array[4], 'approved'), 'ok', 'the day can be approved again');

-- ===== ADVANCE =================================================================================================================
select pg_temp.act(1);
select is(pg_temp.asub(60, (now() at time zone 'Asia/Manila')::date), 'ok', 'SA files an advance request for a guard on day 6');
select is(pg_temp.rv(60), 'for_approval:1', 'the request is for_approval');
select is(pg_temp.cnt($$select count(*) from public.seven_day_advance_requests r where r.guard_id = '27200000-0000-4000-8000-0000000b0060'
  and r.expected_date = (now() at time zone 'Asia/Manila')::date + 1 and r.expected_streak_start = (now() at time zone 'Asia/Manila')::date - 5$$), 1::bigint, 'expected day 7 = tomorrow, streak start = today - 5');
select is(pg_temp.asub(60, (now() at time zone 'Asia/Manila')::date), 'P0409', 'an open duplicate -> P0409');
select is(pg_temp.asub(61, (now() at time zone 'Asia/Manila')::date), 'P0002', 'streak of 4 -> P0002');
select is(pg_temp.asub(62, (now() at time zone 'Asia/Manila')::date), 'P0002', 'streak of 7 -> P0002');
select is(pg_temp.asub(63, (now() at time zone 'Asia/Manila')::date - 3), 'P0002', 'an old latest day -> P0002');
select is(pg_temp.asub(64, (now() at time zone 'Asia/Manila')::date), '42501', 'no streak row for the guard: the same 42501 an out-of-scope caller gets (an in-scope caller cannot tell a missing row either)');
select is(pg_temp.asub(65, (now() at time zone 'Asia/Manila')::date - 1), 'P0409', 'a stale latest_work_date -> P0409');
select is(pg_temp.asub(65, (now() at time zone 'Asia/Manila')::date, 'emergency', 'short'), '22023', 'a short reason -> 22023');
select is(pg_temp.st($$select * from public.seven_day_advance_submit(null, current_date, 'emergency', 'a valid advance reason')$$), '22023', 'a null guard -> 22023');
select is(pg_temp.st($$select * from public.seven_day_advance_submit('27200000-0000-4000-8000-0000000b0065', null, 'emergency', 'a valid advance reason')$$), '22023', 'a null latest date -> 22023');
select pg_temp.act(2);
select is(pg_temp.asub(65, (now() at time zone 'Asia/Manila')::date), '42501', 'SA of B: a guard at site A is refused');
select pg_temp.act(3);
select is(pg_temp.asub(65, (now() at time zone 'Asia/Manila')::date), '42501', 'supervisor-only: refused');
select pg_temp.act(7);
select is(pg_temp.asub(65, (now() at time zone 'Asia/Manila')::date), '42501', 'view-only admin: refused');
select pg_temp.act(8);
select is(pg_temp.asub(65, (now() at time zone 'Asia/Manila')::date), '42501', 'ambiguous login: refused on advance submit');
select pg_temp.act(4);
select is(pg_temp.asub(65, (now() at time zone 'Asia/Manila')::date), 'ok', 'an admin files on behalf');
select pg_temp.act(1);
select is(pg_temp.asub(66, (now() at time zone 'Asia/Manila')::date), 'ok', 'setup: u1 files a request for guard 66');
-- ADVANCE-LEAK: who may ask is judged BEFORE any streak state is read, and every refusal for a caller without scope over the guard is one identical error
-- (without it any active user could probe a guard id for a current streak, its latest work date and its 5/6 length from the P0002 / P0409 codes)
select pg_temp.act(13);
select is(pg_temp.asubm(67, (now() at time zone 'Asia/Manila')::date), '42501:Not allowed', 'SA with no scope anywhere: a guard with a valid 5/6 streak -> 42501');
select is(pg_temp.asubm(64, (now() at time zone 'Asia/Manila')::date), '42501:Not allowed', 'SA with no scope anywhere: a guard with no streak row -> the same 42501');
select is(pg_temp.asubm(65, (now() at time zone 'Asia/Manila')::date - 1), '42501:Not allowed', 'SA with no scope anywhere: a wrong latest date (would be P0409) -> the same 42501');
select is(pg_temp.asubm(61, (now() at time zone 'Asia/Manila')::date), '42501:Not allowed', 'SA with no scope anywhere: a streak of 4 (would be P0002) -> the same 42501');
select pg_temp.act(2);
select is(pg_temp.asubm(67, (now() at time zone 'Asia/Manila')::date), '42501:Not allowed', 'SA of B, guard at A with a valid streak -> 42501 Not allowed');
select is(pg_temp.asubm(64, (now() at time zone 'Asia/Manila')::date), '42501:Not allowed', 'SA of B, guard with no streak row -> the identical error');
select is(pg_temp.asubm(65, (now() at time zone 'Asia/Manila')::date - 1), '42501:Not allowed', 'SA of B, stale latest date (would be P0409) -> the identical error');
select is(pg_temp.asubm(61, (now() at time zone 'Asia/Manila')::date), '42501:Not allowed', 'SA of B, streak of 4 (would be P0002) -> the identical error');
select is(pg_temp.asubm(62, (now() at time zone 'Asia/Manila')::date), '42501:Not allowed', 'SA of B, streak of 7 (would be P0002) -> the identical error');
select is(pg_temp.asubm(63, (now() at time zone 'Asia/Manila')::date - 3), '42501:Not allowed', 'SA of B, a streak that ended 3 days ago (would be P0002) -> the identical error');
select is(pg_temp.asubm(68, (now() at time zone 'Asia/Manila')::date), '42501:Not allowed', 'SA of B, guard at a client the feature does not cover -> the identical error');
select pg_temp.act(1);
select is(pg_temp.asubm(68, (now() at time zone 'Asia/Manila')::date), '42501:Not allowed', 'SA of A in scope of A only: a guard at a client the feature does not cover -> 42501');
-- decide
select pg_temp.act(1);
select is(pg_temp.adec(60, 1, 'approved'), '42501', 'SA: cannot decide a request');
select pg_temp.act(12);
select is(pg_temp.adec(60, 1, 'approved'), '42501', 'ambiguous admin: refused');
select pg_temp.act(6);
select is(pg_temp.adec(66, 1, 'approved'), 'P0403', 'the SA''s linked second login cannot approve the request');
select is(pg_temp.adec(66, 1, 'returned', 'second login returning it'), 'P0403', '... nor return it');
select is(pg_temp.adec(66, 1, 'rejected', 'second login rejecting it'), 'P0403', '... nor reject it');
select pg_temp.act(4);
select is(pg_temp.adec(65, 1, 'approved'), 'P0403', 'the admin who filed on behalf cannot decide it (login)');
select pg_temp.act(10);
select is(pg_temp.adec(60, 1, 'approved'), 'ok', 'another approver approves (no relation to the submitter)');
select is(pg_temp.rv(60), 'approved:2', 'approved, version +1');
select pg_temp.act(5);
select is(pg_temp.adec(60, 2, 'approved'), 'P0409', 'a decided request cannot be decided again');
select is(pg_temp.adec(66, 9, 'approved'), 'P0409', 'a stale version -> P0409');
select is(pg_temp.adec(66, 1, 'returned'), '22023', 'a return without a note -> 22023');
select is(pg_temp.adec(66, 1, 'maybe'), '22023', 'an unknown outcome -> 22023');
select is(pg_temp.st($$select * from public.seven_day_advance_decide(gen_random_uuid(), 1, 'approved', null)$$), 'P0002', 'an unknown request -> P0002');
select is(pg_temp.st($$select * from public.seven_day_advance_decide('27200000-0000-4000-8000-000000dd0010', null, 'approved', null)$$), '22023', 'a null version -> 22023');
select is(pg_temp.adec(66, 1, 'returned', 'add the client contact name'), 'ok', 'return a request');
select is(pg_temp.adec(65, 1, 'rejected', 'the client did not ask for this'), 'ok', 'reject a request');
select is(pg_temp.rv(65) || '|' || pg_temp.rv(66), 'rejected:2|returned:2', 'rejected and returned');
select pg_temp.act(1);
select is(pg_temp.ares(60, 2), 'P0409', 'resubmit of a request that is not returned -> P0409');
select is(pg_temp.ares(66, 1), 'P0409', 'resubmit with a stale version -> P0409');
select is(pg_temp.ares(66, 2, 'emergency', 'short'), '22023', 'resubmit with a short reason -> 22023');
select pg_temp.act(2);
select is(pg_temp.ares(66, 2), '42501', 'SA of B cannot resubmit a request at site A');
select pg_temp.act(1);
select is(pg_temp.ares(66, 2, 'client_request', 'contact name added: the site manager'), 'ok', 'SA resubmits the returned request');
select is(pg_temp.rv(66), 'for_approval:3', 'for_approval again, version +1');
select is(pg_temp.cnt($$select count(*) from public.seven_day_submissions where advance_request_id = (select id from public.seven_day_advance_requests where guard_id = '27200000-0000-4000-8000-0000000b0066')$$), 2::bigint, 'two submissions on the request');
select pg_temp.act(6);
select is(pg_temp.adec(66, 3, 'approved'), 'P0403', 'the second login still cannot approve after the resubmit');
select pg_temp.act(5);
select is(pg_temp.adec(66, 3, 'approved'), 'ok', 'return, resubmit, approve');

-- ===== CHANGE: a reason that still waits (days 30..38) =========================================================================
-- state | live links | earlier reasons kept without a decision, each still on its own submission | `submitted` events from for_approval
create function pg_temp.chg(n int) returns text language sql stable security definer as $$
  select d.status || ':' || d.version
      || '|' || (select count(*) from public.seven_day_duty_links l where l.duty_id = d.id and l.superseded_at is null and l.decision_id is null and l.submission_id = d.current_submission_id)
      || '|' || (select count(*) from public.seven_day_duty_links l where l.duty_id = d.id and l.superseded_reason = 'resubmitted' and l.decision_id is null and l.submission_id <> d.current_submission_id)
      || '|' || (select count(*) from public.seven_day_events v where v.duty_id = d.id and v.event = 'submitted' and v.from_status = 'for_approval' and v.to_status = 'for_approval')
    from public.seven_day_duties d where d.id = pg_temp.dut(n) $$;
grant execute on function pg_temp.chg(int) to public;
-- allow: the SA who filed
select pg_temp.act(1);
select is(pg_temp.sub(array[30], array[1]), 'ok', 'setup: u1 files day 30');
select is(pg_temp.sub(array[30], array[2], 'client_request', 'the corrected reason of day 30'), 'ok', 'change: the SA who filed changes the waiting reason');
select is(pg_temp.chg(30), 'for_approval:3|1|1|1', 'change: version +1, one live link, the old link kept, a submitted event from for_approval');
select is(pg_temp.cnt($$select count(*) from public.seven_day_duty_links l join public.seven_day_submissions s on s.id = l.submission_id
  where l.duty_id = '27200000-0000-4000-8000-000000dd0030'
    and ((l.superseded_at is not null and s.reason_preset = 'emergency' and s.reason_text = 'a valid justification')
      or (l.superseded_at is null and s.reason_preset = 'client_request' and s.reason_text = 'the corrected reason of day 30'))$$), 2::bigint, 'change: the old link keeps the old reason, the live link carries the new one');
-- allow: another SA in scope, and an admin on behalf
select is(pg_temp.sub(array[31], array[1]), 'ok', 'setup: u1 files day 31');
select is(pg_temp.sub(array[32], array[1]), 'ok', 'setup: u1 files day 32');
select pg_temp.act(9);
select is(pg_temp.sub(array[31], array[2], 'other', 'another assistant corrects it'), 'ok', 'change: another SA in scope changes it');
select is(pg_temp.chg(31), 'for_approval:3|1|1|1', 'change by another SA: version +1, one live link, old link kept, event');
select pg_temp.act(4);
select is(pg_temp.sub(array[32], array[2], 'other', 'the office corrects it on behalf'), 'ok', 'change: an admin with edit rights changes it on behalf');
select is(pg_temp.chg(32), 'for_approval:3|1|1|1', 'change on behalf: version +1, one live link, old link kept, event');
select is(pg_temp.dec(array[32], array[3], 'approved'), 'P0403', 'change: the admin who changed the reason cannot approve it');
-- allow: a returned day that was sent again, and a reopened day
select pg_temp.act(1);
select is(pg_temp.sub(array[33], array[1]), 'ok', 'setup: u1 files day 33');
select is(pg_temp.sub(array[34], array[1]), 'ok', 'setup: u1 files day 34');
select pg_temp.act(5);
select is(pg_temp.dec(array[33], array[2], 'returned', 'needs the post details first'), 'ok', 'setup: day 33 returned');
select is(pg_temp.dec(array[34], array[2], 'approved'), 'ok', 'setup: day 34 approved');
select pg_temp.act(4);
select is(pg_temp.dec(array[34], array[3], 'reopen', 'the client withdrew the request'), 'ok', 'setup: day 34 reopened');
select pg_temp.act(1);
select is(pg_temp.sub(array[33], array[3], 'other', 'sent again after the return'), 'ok', 'setup: day 33 sent again');
select is(pg_temp.sub(array[33], array[4], 'other', 'and corrected while it waits'), 'ok', 'change: a returned-then-resent day can be changed');
select is(pg_temp.chg(33), 'for_approval:5|1|1|1', 'change after a return: one live link, the resent reason kept without a decision, event');
select is(pg_temp.cnt($$select count(*) from public.seven_day_duty_links l join public.seven_day_decisions c on c.id = l.decision_id
  where l.duty_id = '27200000-0000-4000-8000-000000dd0033' and l.superseded_reason = 'resubmitted' and c.outcome = 'returned'$$), 1::bigint, 'change after a return: the returned link still has its return');
select is(pg_temp.sub(array[34], array[4], 'other', 'corrected after the reopen'), 'ok', 'change: a reopened day can be changed');
select is(pg_temp.chg(34), 'for_approval:5|1|1|1', 'change after a reopen: one live link, the reopened reason kept, event');
select is(pg_temp.cnt($$select count(*) from public.seven_day_duty_links l join public.seven_day_decisions c on c.id = l.decision_id
  where l.duty_id = '27200000-0000-4000-8000-000000dd0034' and l.superseded_reason = 'reopened' and c.outcome = 'approved'$$), 1::bigint, 'change after a reopen: the old approval stays in the history');
-- deny: day 35 waits, day 36 is approved, day 37 is rejected
select is(pg_temp.sub(array[35], array[1]), 'ok', 'setup: u1 files day 35');
select is(pg_temp.sub(array[36], array[1]), 'ok', 'setup: u1 files day 36');
select is(pg_temp.sub(array[37], array[1]), 'ok', 'setup: u1 files day 37');
select pg_temp.act(5);
select is(pg_temp.dec(array[36], array[2], 'approved'), 'ok', 'setup: day 36 approved');
select is(pg_temp.dec(array[37], array[2], 'rejected', 'this reason does not hold up'), 'ok', 'setup: day 37 rejected');
select pg_temp.act(2);
select is(pg_temp.sub(array[35], array[2], 'other', 'a change that must be refused'), '42501', 'change: an SA of another site is refused');
select pg_temp.act(3);
select is(pg_temp.sub(array[35], array[2], 'other', 'a change that must be refused'), '42501', 'change: supervisor-only is refused');
select pg_temp.act(7);
select is(pg_temp.sub(array[35], array[2], 'other', 'a change that must be refused'), '42501', 'change: a view-only admin is refused');
select pg_temp.act(11);
select is(pg_temp.sub(array[35], array[2], 'other', 'a change that must be refused'), '42501', 'change: an inactive SA is refused');
select pg_temp.act(1);
select is(pg_temp.sub(array[35], array[1], 'other', 'a change that must be refused'), 'P0409', 'change: a stale version is P0409');
select is(pg_temp.sub(array[36], array[3], 'other', 'a change that must be refused'), 'P0409', 'change: an approved day is P0409');
select is(pg_temp.sub(array[37], array[3], 'other', 'a change that must be refused'), 'P0409', 'change: a rejected day is P0409');
select is(pg_temp.chg(35) || ' ' || pg_temp.chg(36) || ' ' || pg_temp.chg(37), 'for_approval:2|1|0|0 approved:3|0|0|0 rejected:3|0|0|0', 'change: a refusal leaves every day and link as it was');
select is(pg_temp.cnt($$select count(*) from public.seven_day_submissions where reason_text = 'a change that must be refused'$$), 0::bigint, 'change: no refused change wrote a submission');
-- the approver who still has the old version open
select is(pg_temp.sub(array[38], array[1]), 'ok', 'setup: u1 files day 38');
select is(pg_temp.sub(array[38], array[2], 'other', 'changed while the approver reads'), 'ok', 'setup: u1 changes day 38');
select pg_temp.act(5);
select is(pg_temp.dec(array[38], array[2], 'approved'), 'P0409', 'change: a decision with the old version is P0409');
select is(pg_temp.sta(38), 'for_approval:3', 'change: the day still waits for a decision');
-- a hand-made versions array that does not start at 1 looks up NULL, which must not pass as a match
select pg_temp.act(1);
select is(pg_temp.sub(array[38], '[0:0]={2}'::int[], 'other', 'a change that must be refused'), 'P0409', 'change: a stale version in an array that does not start at 1 is P0409');

-- ===== ASKED: "Did you ask for a reliever?" (days 22..25, advance guards 67, 69, 70) ================================================
create function pg_temp.suba(p int[], v int[], preset text, asked boolean) returns text language plpgsql as $$
begin perform * from public.seven_day_submit(pg_temp.ids(p), v, preset, 'a valid justification', asked); return 'ok'; exception when others then return sqlstate; end $$;
create function pg_temp.asuba(g int, preset text, asked boolean) returns text language plpgsql as $$
begin perform * from public.seven_day_advance_submit(pg_temp.e(g), (now() at time zone 'Asia/Manila')::date, preset, 'a valid advance reason', asked); return 'ok'; exception when others then return sqlstate; end $$;
create function pg_temp.aresa(g int, v int, preset text, asked boolean) returns text language plpgsql as $$
begin perform * from public.seven_day_advance_resubmit(pg_temp.req(g), v, preset, 'a valid advance reason', asked); return 'ok'; exception when others then return sqlstate; end $$;
-- the answer on the current submission of a day / of a guard's request
create function pg_temp.ans(n int) returns text language sql stable security definer as $$
  select coalesce(s.reliever_asked::text, 'none') from public.seven_day_duties d join public.seven_day_submissions s on s.id = d.current_submission_id where d.id = pg_temp.dut(n) $$;
create function pg_temp.aans(g int) returns text language sql stable security definer as $$
  select coalesce(s.reliever_asked::text, 'none') from public.seven_day_advance_requests r join public.seven_day_submissions s on s.id = r.current_submission_id where r.id = pg_temp.req(g) $$;
grant execute on function pg_temp.suba(int[], int[], text, boolean), pg_temp.asuba(int, text, boolean), pg_temp.aresa(int, int, text, boolean), pg_temp.ans(int), pg_temp.aans(int) to public;
select pg_temp.act(1);
select is(pg_temp.suba(array[22], array[1], 'no_reliever', true), 'ok', 'asked: submit takes a yes');
select is(pg_temp.suba(array[23], array[1], 'no_reliever', false), 'ok', 'asked: submit takes a no');
select is(pg_temp.sub(array[24], array[1], 'no_reliever'), 'ok', 'asked: a submit without the answer (an already-open old page) is taken');
select is(pg_temp.ans(22) || ' ' || pg_temp.ans(23) || ' ' || pg_temp.ans(24), 'true false none', 'asked: each submission stores its own answer, none stays none');
select is(pg_temp.suba(array[25], array[1], 'emergency', false), '22023', 'asked: submit refuses an answer with another reason');
select is(pg_temp.sta(25), 'pending_sa:1', 'asked: the refused day is untouched');
select is(pg_temp.asuba(67, 'emergency', true), '22023', 'asked: advance submit refuses an answer with another reason');
select is(pg_temp.asuba(67, 'no_reliever', true), 'ok', 'asked: advance submit takes a yes');
select is(pg_temp.asuba(69, 'no_reliever', false), 'ok', 'asked: advance submit takes a no');
select is(pg_temp.asub(70, (now() at time zone 'Asia/Manila')::date, 'no_reliever'), 'ok', 'asked: an advance submit without the answer is taken');
select is(pg_temp.aans(67) || ' ' || pg_temp.aans(69) || ' ' || pg_temp.aans(70), 'true false none', 'asked: each request stores its own answer');
select pg_temp.act(5);
select is(pg_temp.adec(67, 1, 'returned', 'sent back to be answered again') || pg_temp.adec(69, 1, 'returned', 'sent back to be answered again')
  || pg_temp.adec(70, 1, 'returned', 'sent back to be answered again'), 'okokok', 'setup: the three requests are returned');
select pg_temp.act(1);
select is(pg_temp.aresa(67, 2, 'client_request', true), '22023', 'asked: resubmit refuses an answer with another reason');
select is(pg_temp.aresa(67, 2, 'no_reliever', false), 'ok', 'asked: resubmit takes a no');
select is(pg_temp.aresa(69, 2, 'no_reliever', true), 'ok', 'asked: resubmit takes a yes');
select is(pg_temp.ares(70, 2, 'no_reliever'), 'ok', 'asked: a resubmit without the answer is taken');
select is(pg_temp.aans(67) || ' ' || pg_temp.aans(69) || ' ' || pg_temp.aans(70), 'false true none', 'asked: the resubmission carries its own answer');
reset role;
-- one overload each (the old signatures are gone); anon may not run it, the session and service roles may
select is((select string_agg(p.proname || ':' || p.pronargs || ':' || has_function_privilege('anon', p.oid, 'EXECUTE') || has_function_privilege('authenticated', p.oid, 'EXECUTE')
    || has_function_privilege('service_role', p.oid, 'EXECUTE'), ',' order by p.proname)
  from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('seven_day_submit', 'seven_day_advance_submit', 'seven_day_advance_resubmit')),
  'seven_day_advance_resubmit:5:falsetruetrue,seven_day_advance_submit:5:falsetruetrue,seven_day_submit:5:falsetruetrue',
  'asked: only the five-argument signatures exist, none open to anon');
select is(pg_temp.st($$insert into public.seven_day_submissions (reason_preset, reason_text, submitted_by_login, reliever_asked)
  values ('emergency', 'a valid justification', gen_random_uuid(), false)$$), '23514', 'asked: the table itself refuses an answer on another reason');

select * from finish();
rollback;
