-- Proof for the 7th-Day Duty notice delivery (migrations 20270227100000_seven_day_duty_delivery.sql, 20270309100000_seven_day_upcoming_notice.sql, 20270315100000_seven_day_grouped_approver_notices.sql, and 20270330100000_seven_day_change_waiting_reason.sql's events). Run by `supabase test db`. Everything rolls back; synthetic fixtures only.
--
-- What each block catches (the production failure):
--   BACKLOG     the first run flooding people with days-old events instead of skipping them.
--   CREATED     one notice per guard instead of one per site (a 7-day backlog = 7 notices); a site SA who moved away before delivery still being told, the new SA missed;
--               a re-run after a crash (cursor put back) inserting every notice a second time.
--   DECISIONS   one decide over several submissions telling a submitter once per day or not at all; a former SA of the site (transferred) being told about a decision.
--   SUBMITTED   an approver who is the submitter (or the submitter's second login) being asked to approve their own reason.
--   GROUPED     each approver getting one notice per guard when one Security Assistant sends reasons for several guards; two submitters merged into one notice; a link filtered to an SA
--               who does not hold every site in it; a day decided before delivery still counted.
--   DISABLED    a disabled notice sending, or leaving the cursor behind so a backlog builds.
--   RETRY       a group that always errors blocking delivery forever instead of being given up after 5 attempts; two erroring groups resetting each other's count so neither is ever given up;
--               one erroring reason taking the same sender's other reasons down with it when the group is given up.
--   CHANGE      a waiting reason changed by its sender leaving the approvers with no notice (changed before delivery) or never told of the new words (changed after it).
--   REPLAY      a cursor put back by hand, with a newer reason of the same sender, having that newer guard's notice swallowed as a repeat of the older one; a reason that was given up never
--               reaching the approvers because a later one of the same sender did; a reason already told (by this or the previous version's notice) being told a second time.
--   CASES       one guard with two waiting streaks counted as one case, so the notice opens only the first of them.
--   SCOPE       a decision, a site correction or a void telling a login about days at a site it cannot read (names, dates, case link); a notice about a reason already decided, an overdue
--               notice about an earlier waiting period, a voided notice describing days that were never decided, an advance application claiming a decision that does not exist.
--   REPEAT      the discipline audience (admin or manager classification `discipline`) missing, or a non-discipline admin included.
--   DATED COVER an SA who lost the permanent site but holds valid dated coverage for the work date getting no decision notice (the read policy admits it, the helper did not);
--               coverage that is revoked, or does not reach the work date, admitting a login the policy refuses.
--   SAFEUPDATE  an UPDATE with no WHERE in the run: PostgREST sessions load `safeupdate`, so every cron run rolled back or returned HTTP 400 and nothing was ever delivered.
--   GRANTS      the delivery routine or the helpers callable by anon / authenticated, or the private group routine by anyone.
--   DAY 6       the SA not warned before a 7th-day duty (today's or last night's duty), warned twice, or warned about a guard who is not on a proven 6th day, was already
--               asked for, or belongs to another client; the warning reaching a supervisor or another site's SA, or the SA of a site the latest duty was corrected away from
--               after the streak view's refresh, or a warning for a latest duty since corrected to another shift or to a day off.
-- Users: 1 SA of A · 3 SA of A (assigned AFTER the event) · 4 approver · 5 admin who submits (primary on e5) · 10 admin, second login of e5 · 6 SA of A (moved to B before delivery) ·
--        8 SA of B only (a former SA of A) · 7 discipline admin · 11 discipline manager · DAY 6: 2 SA of C · 9 supervisor of C
begin;
create extension if not exists pgtap with schema extensions;
select plan(98);

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('27300000-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.e(n int) returns uuid language sql immutable as $$ select ('27300000-0000-4000-8000-0000000b' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.d(n int) returns uuid language sql immutable as $$ select ('27300000-0000-4000-8000-0000000d' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.dut(n int) returns uuid language sql immutable as $$ select ('27300000-0000-4000-8000-000000dd' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.sub(n int) returns uuid language sql immutable as $$ select ('27300000-0000-4000-8000-000000ee' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.dec(n int) returns uuid language sql immutable as $$ select ('27300000-0000-4000-8000-000000ff' || lpad(n::text, 4, '0'))::uuid $$;
create table pg_temp.mark (k text primary key, v bigint);
create function pg_temp.mk(p_k text) returns void language sql as $$ insert into pg_temp.mark values (p_k, (select coalesce(max(id), 0) from public.seven_day_events)) $$;
-- the first event id after a mark (= the group's event_id; a `submitted` / `resubmitted` notice carries the first of the events it covers) and the recipients of a kind for that group
create function pg_temp.first_after(p_k text) returns bigint language sql as $$ select min(id) from public.seven_day_events where id > (select v from pg_temp.mark where k = p_k) $$;
create function pg_temp.rec(p_kind text, p_eid bigint) returns uuid[] language sql as $$
  select coalesce(array_agg(recipient_id order by recipient_id), '{}'::uuid[]) from public.notifications where kind = p_kind and payload ->> 'event_id' = p_eid::text $$;
create function pg_temp.cur(p_v bigint) returns void language sql as $$ update public.seven_day_control set delivered_through_event_id = p_v $$;
create function pg_temp.run() returns jsonb language sql as $$ select public.seven_day_deliver(200) $$;

-- ---- fixtures ---------------------------------------------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role)
select pg_temp.u(n), 'pgtap-sdd-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 11) n;
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['sa', 'supervisor'], status = 'active' where id in (pg_temp.u(1), pg_temp.u(3), pg_temp.u(6), pg_temp.u(8));
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['deployment'] where id in (pg_temp.u(4), pg_temp.u(5), pg_temp.u(10));
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['discipline'] where id = pg_temp.u(7);
update public.profiles set roles = array['admin'], status = 'active', manager_classifications = array['discipline'] where id = pg_temp.u(11);
delete from public.admin_section_restrictions where section_key = 'reports-sa' and classification in ('deployment', 'discipline');
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('discipline', 'reports-sa', 'all');
insert into public.clients (id, name) values ('27300000-0000-4000-8000-0000000c0001', 'McDonalds');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  (pg_temp.d(1), 'pgTAP SDD A', 'NCR', 'Pgtap City', '27300000-0000-4000-8000-0000000c0001', '2025-01-01'),
  (pg_temp.d(2), 'pgTAP SDD B', 'NCR', 'Pgtap City', '27300000-0000-4000-8000-0000000c0001', '2025-01-01');
set local session_replication_role = replica;
insert into public.employees (id, employee_type, status, user_id, linked_user_ids) values
  (pg_temp.e(1), 'sa', 'on_duty', pg_temp.u(1), '{}'), (pg_temp.e(3), 'supervisor', 'on_duty', pg_temp.u(3), '{}'), (pg_temp.e(6), 'supervisor', 'on_duty', pg_temp.u(6), '{}'),
  (pg_temp.e(8), 'sa', 'on_duty', pg_temp.u(8), '{}'), (pg_temp.e(5), 'supervisor', 'on_duty', pg_temp.u(5), array[pg_temp.u(10)]);
insert into public.employees (id, employee_type, status, linked_user_ids) select pg_temp.e(20 + n), 'guard', 'on_duty', '{}'::uuid[] from generate_series(1, 9) n;
set local session_replication_role = origin;
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  (pg_temp.d(1), pg_temp.e(1), 'Security Assistant'), (pg_temp.d(1), pg_temp.e(6), 'Detachment Commander'), (pg_temp.d(2), pg_temp.e(8), 'Security Assistant');
-- days: 1, 2 = guard 21 and 3 = guard 22 (pending at A) · 4..10 = guard 23, seven approved days · 11 = guard 24 approved · 12 = guard 25 returned · 13 = guard 26 for approval
insert into public.seven_day_duties (id, guard_id, work_date, detachment_id, client_kind, shift, streak_start, streak_bounded, day_number, status, pending_since) values
  (pg_temp.dut(1), pg_temp.e(21), '2027-01-10', pg_temp.d(1), 'mcdonalds', 'DS', '2027-01-04', true, 7, 'pending_sa', now()),
  (pg_temp.dut(2), pg_temp.e(21), '2027-01-11', pg_temp.d(1), 'mcdonalds', 'DS', '2027-01-04', true, 8, 'pending_sa', now()),
  (pg_temp.dut(3), pg_temp.e(22), '2027-01-10', pg_temp.d(1), 'mcdonalds', 'DS', '2027-01-04', true, 7, 'pending_sa', now()),
  (pg_temp.dut(12), pg_temp.e(25), '2027-01-10', pg_temp.d(1), 'mcdonalds', 'DS', '2027-01-04', true, 7, 'returned', now());
insert into public.seven_day_duties (id, guard_id, work_date, detachment_id, client_kind, shift, streak_start, streak_bounded, day_number, status)
select pg_temp.dut(3 + n), pg_temp.e(23), ('2027-01-09'::date + n), pg_temp.d(1), 'mcdonalds', 'DS', '2027-01-03', true, 6 + n, 'approved' from generate_series(1, 7) n;
insert into public.seven_day_duties (id, guard_id, work_date, detachment_id, client_kind, shift, streak_start, streak_bounded, day_number, status) values
  (pg_temp.dut(11), pg_temp.e(24), '2027-01-10', pg_temp.d(1), 'mcdonalds', 'DS', '2027-01-04', true, 7, 'approved'),
  (pg_temp.dut(13), pg_temp.e(26), '2027-01-10', pg_temp.d(1), 'mcdonalds', 'DS', '2027-01-04', true, 7, 'for_approval');
-- submissions: 1 by SA 1 (the seven days), 2 by SA 3 (one day), 3 by SA 8 (the returned day), 4 by the admin 5 (for approval)
insert into public.seven_day_submissions (id, reason_preset, reason_text, submitted_by_login, submitted_by_employee, submitted_by_employee_set) values
  (pg_temp.sub(1), 'emergency', 'a valid justification', pg_temp.u(1), pg_temp.e(1), array[pg_temp.e(1)]),
  (pg_temp.sub(2), 'emergency', 'a valid justification', pg_temp.u(3), pg_temp.e(3), array[pg_temp.e(3)]),
  (pg_temp.sub(3), 'emergency', 'a valid justification', pg_temp.u(8), pg_temp.e(8), array[pg_temp.e(8)]),
  (pg_temp.sub(4), 'emergency', 'a valid justification', pg_temp.u(5), pg_temp.e(5), array[pg_temp.e(5)]);
update public.seven_day_duties set current_submission_id = pg_temp.sub(4) where id = pg_temp.dut(13);
insert into public.seven_day_decisions (id, submission_id, outcome, note, decided_by_login, decided_by_employee_set) values
  (pg_temp.dec(1), pg_temp.sub(1), 'approved', null, pg_temp.u(4), '{}'),
  (pg_temp.dec(2), pg_temp.sub(2), 'approved', null, pg_temp.u(4), '{}'),
  (pg_temp.dec(3), pg_temp.sub(3), 'returned', 'a valid return note', pg_temp.u(4), '{}');
create function pg_temp.ev(p_event text, p_duty int, p_sub int default null, p_dec int default null, p_actor int default null, p_at timestamptz default now(), p_det int default 1, p_from text default null) returns void language sql as $$
  insert into public.seven_day_events (duty_id, event, from_status, submission_id, decision_id, actor_login, detachment_id, at, pending_since)
  values (pg_temp.dut(p_duty), p_event, p_from, case when p_sub is null then null else pg_temp.sub(p_sub) end, case when p_dec is null then null else pg_temp.dec(p_dec) end,
          case when p_actor is null then null else pg_temp.u(p_actor) end, pg_temp.d(p_det), p_at, case when p_event = 'overdue' then now() end) $$;
-- the cursor starts at "everything before the fixtures"
select pg_temp.cur((select coalesce(max(id), 0) from public.seven_day_events));
update public.seven_day_control set deliver_errors = '{}'::jsonb;

-- ===== BACKLOG: the first run (no cursor) skips events older than 7 days ====================================================================
select pg_temp.mk('old');
select pg_temp.ev('created', 1, p_at => now() - interval '8 days');
select pg_temp.mk('new');
select pg_temp.ev('created', 1);
select pg_temp.cur(null);
create temp table pg_temp.r1 as select pg_temp.run() as j;
select ok((select (j ->> 'skipped_backlog')::int >= 1 from pg_temp.r1), 'first run: the days-old event is skipped as backlog');
select is(pg_temp.rec('seven_day.created', pg_temp.first_after('old')), '{}'::uuid[], 'first run: no notice for the days-old event');
select is(pg_temp.rec('seven_day.created', pg_temp.first_after('new')), array[pg_temp.u(1), pg_temp.u(6)]::uuid[], 'first run: the recent event reaches the site SAs of that moment');
delete from public.notifications where kind like 'seven_day.%';

-- ===== CREATED: one notice per site and recipient; the SA reassigned before delivery is replaced; a re-run adds nothing =======================
delete from public.detachment_supervisors where detachment_id = pg_temp.d(1) and employee_id = pg_temp.e(6);
insert into public.detachment_supervisors (detachment_id, employee_id, position) values (pg_temp.d(2), pg_temp.e(6), 'Detachment Commander'), (pg_temp.d(1), pg_temp.e(3), 'Detachment Commander');
select pg_temp.cur((select max(id) from public.seven_day_events));
select pg_temp.mk('created');
select pg_temp.ev('created', 1); select pg_temp.ev('created', 2); select pg_temp.ev('created', 3);
select pg_temp.run();
select is(pg_temp.rec('seven_day.created', pg_temp.first_after('created')), array[pg_temp.u(1), pg_temp.u(3)]::uuid[], 'created: the new SA is told, the SA who moved to another site is not');
select is((select count(*)::int from public.notifications where kind = 'seven_day.created'), 2, 'created: three days of two guards = one notice per SA, not one per day');
select is((select (payload ->> 'guard_count')::int from public.notifications where kind = 'seven_day.created' and recipient_id = pg_temp.u(1)), 2, 'created: the notice lists both guards');
select pg_temp.cur((select v from pg_temp.mark where k = 'created'));
select pg_temp.run();
select is((select count(*)::int from public.notifications where kind = 'seven_day.created'), 2, 'created: a re-run after the cursor was put back inserts no duplicate');
delete from public.notifications where kind like 'seven_day.%';

-- ===== DECISIONS: one decide over two submissions; a 7-day decision is one notice; a former SA gets nothing ===================================
select pg_temp.mk('dec');
select pg_temp.ev('approved', n, case when n between 4 and 10 then 1 else 2 end, case when n between 4 and 10 then 1 else 2 end, 4) from generate_series(4, 11) n;
select pg_temp.ev('returned', 12, 3, 3, 4);
select pg_temp.run();
select is(pg_temp.rec('seven_day.approved', pg_temp.first_after('dec')), array[pg_temp.u(1), pg_temp.u(3)]::uuid[], 'decisions: both submitters of one decide are told');
select is((select count(*)::int from public.notifications where kind = 'seven_day.approved'), 2, 'decisions: seven approved days of one submitter are ONE notice, once each');
select is((select count(*)::int from public.notifications where kind = 'seven_day.returned'), 0, 'decisions: a transferred former SA gets no decision notice');
delete from public.notifications where kind like 'seven_day.%';

-- ===== SUBMITTED: the approver who submitted (and their second login) is never asked to approve ============================================
select pg_temp.mk('subm');
select pg_temp.ev('submitted', 13, 4, null, 5);
select pg_temp.run();
-- compared within this file's three admin logins only: any other approver already in the database (a seeded admin) is also told, rightly
select is(array(select x from unnest(pg_temp.rec('seven_day.submitted', pg_temp.first_after('subm'))) x where x in (pg_temp.u(4), pg_temp.u(5), pg_temp.u(10)) order by x),
  array[pg_temp.u(4)]::uuid[], 'submitted: only the other approver is told, not the submitter nor their second login');
delete from public.notifications where kind like 'seven_day.%';

-- ===== DISABLED: nothing sent, the cursor still moves =======================================================================================
update public.notification_registry set enabled = false where source = 'personal' and key = 'seven_day.submitted';
select pg_temp.mk('off');
select pg_temp.ev('submitted', 13, 4, null, 5);
create temp table pg_temp.r2 as select pg_temp.run() as j;
select is((select count(*)::int from public.notifications where kind = 'seven_day.submitted'), 0, 'disabled: no notice is inserted');
select is((select (j ->> 'skipped_disabled')::int from pg_temp.r2), 1, 'disabled: the run reports the skipped group');
select is((select delivered_through_event_id from public.seven_day_control), (select max(id) from public.seven_day_events), 'disabled: the cursor moved past the silent event');
update public.notification_registry set enabled = true where source = 'personal' and key = 'seven_day.submitted';

-- ===== RETRY: a group that always fails is given up after 5 attempts =========================================================================
create function public.pgtap_sdd_boom() returns trigger language plpgsql as $$ begin raise exception 'boom' using errcode = 'XX999'; end $$;
create trigger pgtap_sdd_boom before insert on public.notifications for each row when (new.kind = 'seven_day.overdue') execute function public.pgtap_sdd_boom();
select pg_temp.mk('fail');
select pg_temp.ev('overdue', 1);
create temp table pg_temp.r3 as select pg_temp.run() as j;
select is((select j -> 'errors' from pg_temp.r3), '["XX999"]'::jsonb, 'retry: an erroring group is reported with its SQLSTATE');
select is((select (deliver_errors -> pg_temp.first_after('fail')::text ->> 'attempts')::int from public.seven_day_control), 1, 'retry: the first error counts one attempt');
select pg_temp.run(); select pg_temp.run(); select pg_temp.run(); select pg_temp.run();
select is((select (deliver_errors -> pg_temp.first_after('fail')::text ->> 'attempts')::int from public.seven_day_control), 5, 'retry: five attempts on the same group');
create temp table pg_temp.r4 as select pg_temp.run() as j;
select is((select (j ->> 'gave_up')::int from pg_temp.r4), 1, 'retry: the sixth run gives the group up');
select is((select delivered_through_event_id from public.seven_day_control), (select max(id) from public.seven_day_events), 'retry: the cursor moved past the given-up group');
select is((select count(*)::int from public.notifications where kind = 'seven_day.overdue'), 0, 'retry: the given-up group sent nothing');
drop trigger pgtap_sdd_boom on public.notifications;

-- ===== VOIDED / ADVANCE DECISION =============================================================================================================
-- a decided day that stops counting tells the one who justified it and the one who decided it; an advance request's decision reaches its submitter
select pg_temp.mk('void');
select pg_temp.ev('voided', 4, 1, 1, null, p_from => 'approved');
select pg_temp.run();
select is(pg_temp.rec('seven_day.voided', pg_temp.first_after('void')), array[pg_temp.u(1), pg_temp.u(4)]::uuid[], 'voided: the submitter and the decider of an approved day are told');
insert into public.seven_day_submissions (id, reason_preset, reason_text, submitted_by_login, submitted_by_employee, submitted_by_employee_set, advance_request_id) values
  (pg_temp.sub(5), 'emergency', 'a valid justification', pg_temp.u(3), pg_temp.e(3), array[pg_temp.e(3)], '27300000-0000-4000-8000-0000000f0001');
insert into public.seven_day_advance_requests (id, guard_id, expected_date, expected_streak_start, detachment_id, client_kind, status, current_submission_id) values
  ('27300000-0000-4000-8000-0000000f0001', pg_temp.e(27), '2027-02-10', '2027-02-04', pg_temp.d(1), 'mcdonalds', 'approved', pg_temp.sub(5));
insert into public.seven_day_decisions (id, submission_id, outcome, decided_by_login, decided_by_employee_set) values (pg_temp.dec(5), pg_temp.sub(5), 'approved', pg_temp.u(4), '{}');
select pg_temp.mk('adv');
insert into public.seven_day_events (advance_request_id, event, to_status, submission_id, decision_id, actor_login, detachment_id)
values ('27300000-0000-4000-8000-0000000f0001', 'approved', 'approved', pg_temp.sub(5), pg_temp.dec(5), pg_temp.u(4), pg_temp.d(1));
select pg_temp.run();
select is(pg_temp.rec('seven_day.approved', pg_temp.first_after('adv')), array[pg_temp.u(3)]::uuid[], 'advance decision: the submitter of the request is told');

-- ===== REPEAT: the discipline audience =======================================================================================================
insert into public.seven_day_events (event, guard_id, event_month) values ('repeat', pg_temp.e(21), '2027-01-01');
select pg_temp.run();
select is(pg_temp.rec('seven_day.repeat', (select max(id) from public.seven_day_events)), array[pg_temp.u(7), pg_temp.u(11)]::uuid[], 'repeat: the discipline admin and the discipline manager, nobody else');

-- ===== RETRY, TWO ERRORING GROUPS: each is given up on its own count, nothing stalls ===========================================================
-- a restored group (R) and a site-changed group (S) both always error. Without a count per group the second error overwrites the first one's memory and neither is ever given up.
delete from public.notifications where kind like 'seven_day.%';
create trigger pgtap_sdd_boom2 before insert on public.notifications for each row when (new.kind in ('seven_day.restored', 'seven_day.site_changed')) execute function public.pgtap_sdd_boom();
select pg_temp.mk('two');
select pg_temp.ev('restored', 1);
select pg_temp.ev('site_changed', 2);
select pg_temp.run(); select pg_temp.run(); select pg_temp.run(); select pg_temp.run(); select pg_temp.run(); select pg_temp.run();
select is((select deliver_errors -> pg_temp.first_after('two')::text ->> 'attempts' from public.seven_day_control), '5', 'retry (two groups): the first group keeps its 5 attempts when the second one starts to error');
select is((select deliver_errors -> (pg_temp.first_after('two') + 1)::text ->> 'attempts' from public.seven_day_control), '1', 'retry (two groups): the second group has its own count');
select pg_temp.run(); select pg_temp.run(); select pg_temp.run(); select pg_temp.run();
create temp table pg_temp.r5 as select pg_temp.run() as j;
select is((select j -> 'gave_up_events' from pg_temp.r5), to_jsonb(array[pg_temp.first_after('two'), pg_temp.first_after('two') + 1]), 'retry (two groups): both are given up, and the run names them');
select is((select delivered_through_event_id from public.seven_day_control), (select max(id) from public.seven_day_events), 'retry (two groups): the cursor moved past both');
drop trigger pgtap_sdd_boom2 on public.notifications;

-- ===== SCOPE: a notice is built from the days its recipient can read ============================================================================
-- one decide over a day at site A (submitted by SA 3) and a day at site B (submitted by SA 8) of the same guard and streak
delete from public.notifications where kind like 'seven_day.%';
insert into public.seven_day_duties (id, guard_id, work_date, detachment_id, client_kind, shift, streak_start, streak_bounded, day_number, status) values
  (pg_temp.dut(14), pg_temp.e(28), '2027-02-01', pg_temp.d(1), 'mcdonalds', 'DS', '2027-01-26', true, 7, 'approved'),
  (pg_temp.dut(15), pg_temp.e(28), '2027-02-02', pg_temp.d(2), 'mcdonalds', 'DS', '2027-01-26', true, 8, 'approved');
select pg_temp.mk('scope');
select pg_temp.ev('approved', 14, 2, 2, 4);
select pg_temp.ev('approved', 15, 3, 3, 4, p_det => 2);
select pg_temp.run();
select is(pg_temp.rec('seven_day.approved', pg_temp.first_after('scope')), array[pg_temp.u(3), pg_temp.u(8)]::uuid[], 'scope: both submitters of the decision are told');
select is((select payload ->> 'duty_id' from public.notifications where kind = 'seven_day.approved' and recipient_id = pg_temp.u(3)), pg_temp.dut(14)::text, 'scope: the site A submitter is linked to the site A day only');
select is((select (payload ->> 'detachment_name') || '/' || (payload ->> 'day_count') || '/' || (payload ->> 'first_work_date') from public.notifications where kind = 'seven_day.approved' and recipient_id = pg_temp.u(8)),
          'pgTAP SDD B/1/2027-02-02', 'scope: the site B submitter reads site B, one day and its own date, nothing of site A');
select is((select payload -> 'work_dates' from public.notifications where kind = 'seven_day.approved' and recipient_id = pg_temp.u(8)), '["2027-02-02"]'::jsonb,
          'scope: the notice lists the exact decided work dates, for the email recheck');

-- one decide call over two sites for ONE reader who can read both: a notice per site, never one notice naming the first site over days of two (the email recheck is per site)
insert into public.seven_day_submissions (id, reason_preset, reason_text, submitted_by_login, submitted_by_employee, submitted_by_employee_set) values
  (pg_temp.sub(8), 'emergency', 'a valid justification', pg_temp.u(10), pg_temp.e(5), array[pg_temp.e(5)]);
insert into public.seven_day_duties (id, guard_id, work_date, detachment_id, client_kind, shift, streak_start, streak_bounded, day_number, status, current_submission_id) values
  (pg_temp.dut(18), pg_temp.e(29), '2027-03-01', pg_temp.d(1), 'mcdonalds', 'DS', '2027-02-23', true, 7, 'approved', pg_temp.sub(8)),
  (pg_temp.dut(19), pg_temp.e(29), '2027-03-02', pg_temp.d(2), 'mcdonalds', 'DS', '2027-02-23', true, 8, 'approved', pg_temp.sub(8));
delete from public.notifications where kind like 'seven_day.%';
select pg_temp.mk('twosite');
select pg_temp.ev('approved', 18, 8, null, 4);
select pg_temp.ev('approved', 19, 8, null, 4, p_det => 2);
select pg_temp.run();
select is((select string_agg((payload ->> 'detachment_name') || '/' || (payload ->> 'day_count'), ',' order by payload ->> 'detachment_name') from public.notifications
            where kind = 'seven_day.approved' and recipient_id = pg_temp.u(10)), 'pgTAP SDD A/1,pgTAP SDD B/1', 'scope: one reader with two sites in one decision gets one notice per site');

-- the same two days voided in ONE group (one guard, one event site, one moment) while the days now sit at two sites: one voided notice per site for the one reader, each with its own
-- event_id (the second is not dropped by the dedupe index)
delete from public.notifications where kind like 'seven_day.%';
select pg_temp.mk('voidtwo');
select pg_temp.ev('voided', 18, 8, null, null, p_from => 'approved');
select pg_temp.ev('voided', 19, 8, null, null, p_from => 'approved');
select pg_temp.run();
select is((select count(distinct payload ->> 'event_id')::text || '/' || string_agg(payload ->> 'detachment_name', ',' order by payload ->> 'detachment_name') from public.notifications
            where kind = 'seven_day.voided' and recipient_id = pg_temp.u(10)), '2/pgTAP SDD A,pgTAP SDD B', 'voided: one reader with days at two sites gets one notice per site, each kept');
delete from public.notifications where kind like 'seven_day.%';

-- two guards created at site A; one of them is corrected to site B before delivery: each site is told about its own guard only
delete from public.notifications where kind like 'seven_day.%';
insert into public.seven_day_duties (id, guard_id, work_date, detachment_id, client_kind, shift, streak_start, streak_bounded, day_number, status, pending_since) values
  (pg_temp.dut(16), pg_temp.e(29), '2027-02-10', pg_temp.d(1), 'mcdonalds', 'DS', '2027-02-04', true, 7, 'pending_sa', now()),
  (pg_temp.dut(17), pg_temp.e(25), '2027-02-10', pg_temp.d(2), 'mcdonalds', 'DS', '2027-02-04', true, 7, 'pending_sa', now());
select pg_temp.mk('moved');
select pg_temp.ev('created', 16); select pg_temp.ev('created', 17);
select pg_temp.run();
select is(pg_temp.rec('seven_day.created', pg_temp.first_after('moved')), array[pg_temp.u(1), pg_temp.u(3)]::uuid[], 'site correction: the SAs of site A are told about the guard still at A');
select is(pg_temp.rec('seven_day.created', pg_temp.first_after('moved') + 1), array[pg_temp.u(6), pg_temp.u(8)]::uuid[], 'site correction: the SAs of site B are told about the guard now at B');
select is((select payload -> 'guards' -> 0 ->> 'guard_id' from public.notifications where kind = 'seven_day.created' and recipient_id = pg_temp.u(1)), pg_temp.e(29)::text, 'site correction: site A is not shown the guard of site B');
select is((select (payload ->> 'guard_count') || '/' || (payload -> 'guards' -> 0 ->> 'guard_id') from public.notifications where kind = 'seven_day.created' and recipient_id = pg_temp.u(8)),
          '1/' || pg_temp.e(25)::text, 'site correction: site B is shown only its own guard');

-- a reason decided before delivery makes no approval request; a request that still waits counts only its waiting days
delete from public.notifications where kind like 'seven_day.%';
select pg_temp.mk('late');
select pg_temp.ev('submitted', 11, 1, null, 3);
select pg_temp.run();
select is(pg_temp.rec('seven_day.submitted', pg_temp.first_after('late')), '{}'::uuid[], 'submitted: a day already decided makes no request for the approvers');
select pg_temp.mk('half');
select pg_temp.ev('submitted', 13, 4, null, 5); select pg_temp.ev('submitted', 11, 4, null, 5);
select pg_temp.run();
select is((select payload ->> 'day_count' from public.notifications where kind = 'seven_day.submitted' and recipient_id = pg_temp.u(4)), '1', 'submitted: only the day still waiting is counted');

-- an overdue notice about an earlier waiting period is dropped (the day was returned and sent again since); one about the current period is sent
delete from public.notifications where kind like 'seven_day.%';
update public.seven_day_duties set pending_since = now() + interval '1 hour' where id = pg_temp.dut(2);
select pg_temp.mk('od1');
select pg_temp.ev('overdue', 2);
select pg_temp.mk('od2');
select pg_temp.ev('overdue', 3);
select pg_temp.run();
select is(pg_temp.rec('seven_day.overdue', pg_temp.first_after('od1')), '{}'::uuid[], 'overdue: an event about an earlier waiting period makes no notice');
select is(pg_temp.rec('seven_day.overdue', pg_temp.first_after('od2')), array[pg_temp.u(1), pg_temp.u(3)]::uuid[], 'overdue: an event about the current waiting period reaches the site SAs');

-- a streak voided while only one of its days was ever decided: the notice describes the decided day, whatever event comes first
delete from public.notifications where kind like 'seven_day.%';
select pg_temp.mk('vmix');
select pg_temp.ev('voided', 6, p_from => 'pending_sa');
select pg_temp.ev('voided', 5, 1, 1, null, p_from => 'approved');
select pg_temp.run();
select is((select (payload ->> 'was') || '/' || (payload ->> 'day_count') || '/' || (payload ->> 'duty_id') from public.notifications where kind = 'seven_day.voided' and recipient_id = pg_temp.u(1)),
          'approved/1/' || pg_temp.dut(5)::text, 'voided: the notice is about the one decided day and its status');
select is(pg_temp.rec('seven_day.voided', pg_temp.first_after('vmix')), array[pg_temp.u(1), pg_temp.u(4)]::uuid[], 'voided: the submitter and decider of the decided day are told');

-- an advance request matched to a day while still waiting: the notice carries the state it was in
delete from public.notifications where kind like 'seven_day.%';
select pg_temp.mk('app');
insert into public.seven_day_events (duty_id, event, from_status, to_status, submission_id, detachment_id) values (pg_temp.dut(13), 'advance_applied', 'pending_sa', 'for_approval', pg_temp.sub(4), pg_temp.d(1));
select pg_temp.run();
select is((select payload ->> 'applied_status' from public.notifications where kind = 'seven_day.advance_applied' and recipient_id = pg_temp.u(4)), 'for_approval', 'advance application: the notice carries the status the request had');

-- the same application, but the day was decided before the run: no notice may say it is still waiting
delete from public.notifications where kind like 'seven_day.%';
update public.seven_day_duties set status = 'approved' where id = pg_temp.dut(13);
select pg_temp.mk('app2');
insert into public.seven_day_events (duty_id, event, from_status, to_status, submission_id, detachment_id) values (pg_temp.dut(13), 'advance_applied', 'pending_sa', 'for_approval', pg_temp.sub(4), pg_temp.d(1));
select pg_temp.run();
select is(pg_temp.rec('seven_day.advance_applied', pg_temp.first_after('app2')), '{}'::uuid[], 'advance application: a day decided before delivery makes no "still waiting" notice');

-- an advance request returned and sent again twice before delivery: the approvers still hear about the submission now waiting, and its submitter (not the first one's) is left out
delete from public.notifications where kind like 'seven_day.%';
insert into public.seven_day_submissions (id, reason_preset, reason_text, submitted_by_login, submitted_by_employee, submitted_by_employee_set, advance_request_id) values
  (pg_temp.sub(6), 'emergency', 'a valid justification', pg_temp.u(4), pg_temp.e(1), array[pg_temp.e(1)], '27300000-0000-4000-8000-0000000f0002'),
  (pg_temp.sub(7), 'emergency', 'a valid justification', pg_temp.u(5), pg_temp.e(5), array[pg_temp.e(5)], '27300000-0000-4000-8000-0000000f0002');
insert into public.seven_day_advance_requests (id, guard_id, expected_date, expected_streak_start, detachment_id, client_kind, status, current_submission_id) values
  ('27300000-0000-4000-8000-0000000f0002', pg_temp.e(28), '2027-02-11', '2027-02-05', pg_temp.d(1), 'mcdonalds', 'for_approval', pg_temp.sub(7));
select pg_temp.mk('adv2');
insert into public.seven_day_events (advance_request_id, event, to_status, submission_id, actor_login, detachment_id) values
  ('27300000-0000-4000-8000-0000000f0002', 'advance_resubmitted', 'for_approval', pg_temp.sub(6), pg_temp.u(4), pg_temp.d(1)),
  ('27300000-0000-4000-8000-0000000f0002', 'advance_resubmitted', 'for_approval', pg_temp.sub(7), pg_temp.u(5), pg_temp.d(1));
select pg_temp.run();
select is((select coalesce(array_agg(n.recipient_id order by n.recipient_id), '{}'::uuid[]) from public.notifications n
            where n.kind = 'seven_day.advance_resubmitted' and n.payload ->> 'event_id' = pg_temp.first_after('adv2')::text and n.recipient_id in (select pg_temp.u(i) from generate_series(1, 11) i)),
          array[pg_temp.u(4)]::uuid[], 'advance resubmitted twice: the approvers are told for the current submission, minus its own submitter and their second login');

-- ===== GROUPED: the approvers get one notice per submitter and delivery run, not one per guard ===================================================
delete from public.notifications where kind like 'seven_day.%';
set local session_replication_role = replica;
update public.employees set full_name = 'Sample, SA 1' where id = pg_temp.e(1);
update public.employees set full_name = 'Sample, Admin 5' where id = pg_temp.e(5);
insert into public.employees (id, employee_type, status, linked_user_ids, full_name) select pg_temp.e(n), 'guard', 'on_duty', '{}'::uuid[], 'Sample, Guard ' || n from generate_series(31, 32) n;
set local session_replication_role = origin;
-- submissions 11 and 12 by the admin 5 (two guards, two presses), 13 by the SA 1
insert into public.seven_day_submissions (id, reason_preset, reason_text, submitted_by_login, submitted_by_employee, submitted_by_employee_set) values
  (pg_temp.sub(11), 'emergency', 'a valid justification', pg_temp.u(5), pg_temp.e(5), array[pg_temp.e(5)]),
  (pg_temp.sub(12), 'emergency', 'a valid justification', pg_temp.u(5), pg_temp.e(5), array[pg_temp.e(5)]),
  (pg_temp.sub(13), 'emergency', 'a valid justification', pg_temp.u(1), pg_temp.e(1), array[pg_temp.e(1)]);
insert into public.seven_day_duties (id, guard_id, work_date, detachment_id, client_kind, shift, streak_start, streak_bounded, day_number, status, current_submission_id) values
  (pg_temp.dut(20), pg_temp.e(31), '2027-05-10', pg_temp.d(1), 'mcdonalds', 'DS', '2027-05-04', true, 7, 'for_approval', pg_temp.sub(11)),
  (pg_temp.dut(21), pg_temp.e(32), '2027-05-10', pg_temp.d(1), 'mcdonalds', 'DS', '2027-05-04', true, 7, 'for_approval', pg_temp.sub(12)),
  (pg_temp.dut(22), pg_temp.e(32), '2027-05-11', pg_temp.d(1), 'mcdonalds', 'DS', '2027-05-04', true, 8, 'for_approval', pg_temp.sub(12));
select pg_temp.mk('grp');
select pg_temp.ev('submitted', 20, 11, null, 5, p_at => now() - interval '2 minutes');
select pg_temp.ev('submitted', 21, 12, null, 5, p_at => now() - interval '1 minute');
select pg_temp.ev('submitted', 22, 12, null, 5, p_at => now() - interval '1 minute');
select pg_temp.run();
select is((select string_agg(concat_ws('|', payload ->> 'guard_count', payload ->> 'day_count', (select string_agg(g ->> 'name', '; ') from jsonb_array_elements(payload -> 'guards') g),
                                        payload ->> 'more', payload ->> 'sa_id', payload ->> 'submitted_by_name'), ' + ') from public.notifications where kind = 'seven_day.submitted' and recipient_id = pg_temp.u(4)),
          '2|3|Sample, Guard 31; Sample, Guard 32|0|' || pg_temp.e(1)::text || '|Sample, Admin 5', 'grouped: two submissions of one submitter are ONE notice naming both guards and the site SA');
select is((select payload -> 'guards' -> 1 from public.notifications where kind = 'seven_day.submitted' and recipient_id = pg_temp.u(4) and payload ->> 'event_id' = pg_temp.first_after('grp')::text),
          jsonb_build_object('guard_id', pg_temp.e(32), 'name', 'Sample, Guard 32', 'first_work_date', '2027-05-10', 'last_work_date', '2027-05-11'), 'grouped: each guard carries their own first and last date');
select is((select array_agg(recipient_id order by recipient_id) from public.notifications where kind = 'seven_day.submitted' and recipient_id in (pg_temp.u(4), pg_temp.u(5), pg_temp.u(10))),
          array[pg_temp.u(4)]::uuid[], 'grouped: the submitter and their second login still get nothing');
select pg_temp.cur((select v from pg_temp.mark where k = 'grp'));
select pg_temp.run();
select is((select count(*)::int from public.notifications where kind = 'seven_day.submitted' and recipient_id = pg_temp.u(4)), 1, 'grouped: a re-run after the cursor was put back adds nothing');

-- two submitters in one run stay two notices
delete from public.notifications where kind like 'seven_day.%';
update public.seven_day_duties set current_submission_id = pg_temp.sub(13) where id = pg_temp.dut(21);
select pg_temp.ev('submitted', 20, 11, null, 5); select pg_temp.ev('submitted', 21, 13, null, 1);
select pg_temp.run();
select is((select string_agg((payload ->> 'guard_count') || '/' || (payload ->> 'submitted_by_name'), ',' order by payload ->> 'submitted_by_name') from public.notifications
            where kind = 'seven_day.submitted' and recipient_id = pg_temp.u(4)), '1/Sample, Admin 5,1/Sample, SA 1', 'grouped: two submitters are two notices');

-- one submitter over the sites of two different SAs: no single SA to filter the approvals page to (returned reasons sent again group the same way)
delete from public.notifications where kind like 'seven_day.%';
update public.seven_day_duties set current_submission_id = pg_temp.sub(12), detachment_id = pg_temp.d(2) where id = pg_temp.dut(21);
select pg_temp.ev('resubmitted', 20, 11, null, 5, p_at => now() - interval '2 minutes');
select pg_temp.ev('resubmitted', 21, 12, null, 5, p_det => 2);
select pg_temp.run();
select is((select string_agg((payload ->> 'guard_count') || '/' || coalesce((payload -> 'sa_id')::text, 'missing'), ',') from public.notifications
            where kind = 'seven_day.resubmitted' and recipient_id = pg_temp.u(4)), '2/null', 'grouped: sites of two different SAs make one notice with sa_id null');

-- one guard decided before delivery: only the waiting one is named and counted
delete from public.notifications where kind like 'seven_day.%';
update public.seven_day_duties set status = 'approved' where id = pg_temp.dut(21);
select pg_temp.ev('submitted', 20, 11, null, 5); select pg_temp.ev('submitted', 21, 12, null, 5, p_det => 2);
select pg_temp.run();
select is((select string_agg(concat_ws('|', payload ->> 'guard_count', payload ->> 'day_count', payload -> 'guards' -> 0 ->> 'name', payload ->> 'sa_id'), ' + ') from public.notifications
            where kind = 'seven_day.submitted' and recipient_id = pg_temp.u(4)), '1|1|Sample, Guard 31|' || pg_temp.e(1)::text, 'grouped: a day decided before delivery is neither named nor counted');

-- one sender (the admin 5): guard 33's reason always errors, guard 34's waits with it, guard 35's arrives while it is still erroring
delete from public.notifications where kind like 'seven_day.%';
set local session_replication_role = replica;
insert into public.employees (id, employee_type, status, linked_user_ids, full_name) select pg_temp.e(n), 'guard', 'on_duty', '{}'::uuid[], 'Sample, Guard ' || n from generate_series(33, 36) n;
set local session_replication_role = origin;
insert into public.seven_day_submissions (id, reason_preset, reason_text, submitted_by_login, submitted_by_employee, submitted_by_employee_set)
select pg_temp.sub(n), 'emergency', 'a valid justification', pg_temp.u(5), pg_temp.e(5), array[pg_temp.e(5)] from generate_series(14, 18) n;
insert into public.seven_day_duties (id, guard_id, work_date, detachment_id, client_kind, shift, streak_start, streak_bounded, day_number, status, current_submission_id)
select pg_temp.dut(9 + n), pg_temp.e(19 + n), '2027-06-07', pg_temp.d(1), 'mcdonalds', 'DS', '2027-06-01', true, 7, 'for_approval', pg_temp.sub(n) from generate_series(14, 16) n;
create trigger pgtap_sdd_boom3 before insert on public.notifications for each row
  when (new.kind = 'seven_day.submitted' and new.payload::text like '%Sample, Guard 33%') execute function public.pgtap_sdd_boom();
select pg_temp.mk('own');
select pg_temp.ev('submitted', 23, 14, null, 5);
select pg_temp.ev('submitted', 24, 15, null, 5);
select pg_temp.run();
select pg_temp.run(); select pg_temp.run(); select pg_temp.run(); select pg_temp.run();
select pg_temp.ev('submitted', 25, 16, null, 5);
create temp table pg_temp.r6 as select pg_temp.run() as j;
select is((select j -> 'gave_up_events' from pg_temp.r6), to_jsonb(array[pg_temp.first_after('own')]), 'retry (one sender): only the erroring reason is given up');
select is((select string_agg(payload -> 'guards' -> 0 ->> 'name' || '/' || (payload ->> 'guard_count'), ' + ' order by payload -> 'guards' -> 0 ->> 'name') from public.notifications
            where kind = 'seven_day.submitted' and recipient_id = pg_temp.u(4)), 'Sample, Guard 34/1 + Sample, Guard 35/1', 'retry (one sender): the second and the later reason are delivered');
drop trigger pgtap_sdd_boom3 on public.notifications;

-- the cause removed and the cursor put back before the given-up reason: the notices of the two others stay, and only the missed one is told
select pg_temp.cur((select v from pg_temp.mark where k = 'own'));
select pg_temp.run();
select is((select string_agg(payload -> 'guards' -> 0 ->> 'name' || '/' || (payload ->> 'guard_count'), ' + ' order by payload -> 'guards' -> 0 ->> 'name') from public.notifications
            where kind = 'seven_day.submitted' and recipient_id = pg_temp.u(4)), 'Sample, Guard 33/1 + Sample, Guard 34/1 + Sample, Guard 35/1',
          'retry (one sender): a replay delivers the given-up reason, about that guard only');

-- the cursor put back by hand, and a newer reason of the same sender before the next run (that run completed, so the reasons group again)
delete from public.notifications where kind like 'seven_day.%';
select pg_temp.mk('replay');
select pg_temp.ev('submitted', 24, 15, null, 5);
select pg_temp.run();
select pg_temp.cur((select v from pg_temp.mark where k = 'replay'));
select pg_temp.ev('submitted', 25, 16, null, 5);
select pg_temp.run();
select is((select string_agg((select string_agg(g ->> 'name', '; ') from jsonb_array_elements(payload -> 'guards') g), ' + ' order by (payload ->> 'event_id')::bigint) from public.notifications
            where kind = 'seven_day.submitted' and recipient_id = pg_temp.u(4)), 'Sample, Guard 34 + Sample, Guard 35', 'replay: the newer reason reaches the approver in a new notice');
select pg_temp.cur((select v from pg_temp.mark where k = 'replay'));
select pg_temp.run();
select is((select count(*)::int from public.notifications where kind = 'seven_day.submitted' and recipient_id = pg_temp.u(4)), 2, 'replay: the same events again add nothing');

-- one guard, two waiting streaks (two days of the first, one of the second), two submissions
delete from public.notifications where kind like 'seven_day.%';
insert into public.seven_day_duties (id, guard_id, work_date, detachment_id, client_kind, shift, streak_start, streak_bounded, day_number, status, current_submission_id) values
  (pg_temp.dut(26), pg_temp.e(36), '2027-06-07', pg_temp.d(1), 'mcdonalds', 'DS', '2027-06-01', true, 7, 'for_approval', pg_temp.sub(17)),
  (pg_temp.dut(27), pg_temp.e(36), '2027-06-08', pg_temp.d(1), 'mcdonalds', 'DS', '2027-06-01', true, 8, 'for_approval', pg_temp.sub(17)),
  (pg_temp.dut(28), pg_temp.e(36), '2027-06-16', pg_temp.d(1), 'mcdonalds', 'DS', '2027-06-10', true, 7, 'for_approval', pg_temp.sub(18));
select pg_temp.ev('submitted', 26, 17, null, 5); select pg_temp.ev('submitted', 27, 17, null, 5); select pg_temp.ev('submitted', 28, 18, null, 5);
select pg_temp.run();
select is((select string_agg(concat_ws('|', payload ->> 'guard_count', payload ->> 'case_count', payload ->> 'day_count'), ' + ') from public.notifications
            where kind = 'seven_day.submitted' and recipient_id = pg_temp.u(4)), '1|2|3', 'cases: one guard with two waiting streaks is one notice about two cases');

-- ===== REPLAY, COVERAGE: what an approver was already told is not told again, however the events are grouped the second time ==================
-- one sender (the admin 5): one submission per guard, except submission 25 (two days of guard 65)
set local session_replication_role = replica;
insert into public.employees (id, employee_type, status, linked_user_ids, full_name) select pg_temp.e(n), 'guard', 'on_duty', '{}'::uuid[], 'Sample, Guard ' || n from generate_series(61, 66) n;
set local session_replication_role = origin;
insert into public.seven_day_submissions (id, reason_preset, reason_text, submitted_by_login, submitted_by_employee, submitted_by_employee_set)
select pg_temp.sub(n), 'emergency', 'a valid justification', pg_temp.u(5), pg_temp.e(5), array[pg_temp.e(5)] from generate_series(21, 26) n;
insert into public.seven_day_duties (id, guard_id, work_date, detachment_id, client_kind, shift, streak_start, streak_bounded, day_number, status, current_submission_id)
select pg_temp.dut(v.d), pg_temp.e(v.g), v.w, pg_temp.d(1), 'mcdonalds', 'DS', '2027-07-01', true, v.n, 'for_approval', pg_temp.sub(v.s)
  from (values (31, 61, '2027-07-07'::date, 7, 21), (32, 62, '2027-07-07', 7, 22), (33, 63, '2027-07-07', 7, 23), (34, 64, '2027-07-07', 7, 24),
               (35, 65, '2027-07-07', 7, 25), (36, 65, '2027-07-08', 8, 25), (37, 66, '2027-07-07', 7, 26)) v(d, g, w, n, s);

-- two reasons told in one notice; on the replay an unrelated group errors once, so the two are read one by one
delete from public.notifications where kind like 'seven_day.%';
select pg_temp.mk('cov1');
select pg_temp.ev('submitted', 31, 21, null, 5); select pg_temp.ev('submitted', 32, 22, null, 5);
select pg_temp.run();
select pg_temp.cur((select v from pg_temp.mark where k = 'cov1'));
select pg_temp.ev('restored', 1);
create trigger pgtap_sdd_boom4 before insert on public.notifications for each row when (new.kind = 'seven_day.restored') execute function public.pgtap_sdd_boom();
select pg_temp.run();
drop trigger pgtap_sdd_boom4 on public.notifications;
select pg_temp.run();
select is((select count(*)::int from public.notifications where kind = 'seven_day.submitted' and recipient_id = pg_temp.u(4)), 1, 'replay: reasons told together are not told again one by one');

-- on the replay a newer reason of the same sender is already decided
delete from public.notifications where kind like 'seven_day.%';
select pg_temp.mk('cov2');
select pg_temp.ev('submitted', 33, 23, null, 5);
select pg_temp.run();
select pg_temp.cur((select v from pg_temp.mark where k = 'cov2'));
select pg_temp.ev('submitted', 34, 24, null, 5);
update public.seven_day_duties set status = 'approved' where id = pg_temp.dut(34);
select pg_temp.run();
select is((select count(*)::int from public.notifications where kind = 'seven_day.submitted' and recipient_id = pg_temp.u(4)), 1, 'replay: a newer reason already decided makes no second notice');

-- a notice written by the previous version: no event_ids, event_id = the first event of its submission
delete from public.notifications where kind like 'seven_day.%';
select pg_temp.mk('cov3');
select pg_temp.ev('submitted', 35, 25, null, 5); select pg_temp.ev('submitted', 36, 25, null, 5);
select pg_temp.run();
update public.notifications set payload = (payload - array['event_ids', 'work_dates', 'guards', 'guard_count', 'case_count', 'more', 'submitted_by_name', 'sa_id']) || jsonb_build_object('event_id', pg_temp.first_after('cov3')) where kind = 'seven_day.submitted';
select pg_temp.cur((select v from pg_temp.mark where k = 'cov3'));
select pg_temp.run();
select is((select count(*)::int from public.notifications where kind = 'seven_day.submitted' and recipient_id = pg_temp.u(4)), 1, 'replay: a notice in the old format is recognised');
select pg_temp.cur((select v from pg_temp.mark where k = 'cov3'));
select pg_temp.ev('submitted', 37, 26, null, 5);
select pg_temp.run();
select is((select string_agg(coalesce((select string_agg(g ->> 'name', '; ') from jsonb_array_elements(payload -> 'guards') g), payload ->> 'guard_name'), ' + ' order by (payload ->> 'event_id')::bigint) from public.notifications
            where kind = 'seven_day.submitted' and recipient_id = pg_temp.u(4)), 'Sample, Guard 65 + Sample, Guard 66', 'replay: a newer reason beside an old-format notice is told on its own');

-- days 7 and 9 of guard 67 in submission 27, told in an old-format notice; day 8 is submission 28, sent before that notice and never told
delete from public.notifications where kind like 'seven_day.%';
set local session_replication_role = replica;
insert into public.employees (id, employee_type, status, linked_user_ids, full_name) values (pg_temp.e(67), 'guard', 'on_duty', '{}'::uuid[], 'Sample, Guard 67');
set local session_replication_role = origin;
insert into public.seven_day_submissions (id, reason_preset, reason_text, submitted_by_login, submitted_by_employee, submitted_by_employee_set)
select pg_temp.sub(n), 'emergency', 'a valid justification', pg_temp.u(5), pg_temp.e(5), array[pg_temp.e(5)] from generate_series(27, 28) n;
insert into public.seven_day_duties (id, guard_id, work_date, detachment_id, client_kind, shift, streak_start, streak_bounded, day_number, status, current_submission_id)
select pg_temp.dut(v.d), pg_temp.e(67), v.w, pg_temp.d(1), 'mcdonalds', 'DS', '2027-07-01', true, v.n, 'for_approval', pg_temp.sub(v.s)
  from (values (38, '2027-07-07'::date, 7, 27), (39, '2027-07-09', 9, 27), (40, '2027-07-08', 8, 28)) v(d, w, n, s);
select pg_temp.mk('cov4');
select pg_temp.ev('submitted', 38, 27, null, 5); select pg_temp.ev('submitted', 39, 27, null, 5);
select pg_temp.run();
update public.notifications set payload = (payload - array['event_ids', 'work_dates', 'guards', 'guard_count', 'case_count', 'more', 'submitted_by_name', 'sa_id']) || jsonb_build_object('event_id', pg_temp.first_after('cov4')) where kind = 'seven_day.submitted';
select pg_temp.ev('submitted', 40, 28, null, 5, p_at => now() - interval '1 minute');
select pg_temp.cur((select v from pg_temp.mark where k = 'cov4'));
select pg_temp.run();
select is((select string_agg(concat_ws('|', payload ->> 'day_count', payload ->> 'first_work_date', payload ->> 'last_work_date'), ' + ' order by (payload ->> 'event_id')::bigint) from public.notifications
            where kind = 'seven_day.submitted' and recipient_id = pg_temp.u(4)), '2|2027-07-07|2027-07-09 + 1|2027-07-08|2027-07-08',
          'replay: a separate reason for a day between the two dates of an old-format notice is told, and those two days are not told again');

-- ===== DATED COVER ===========================================================================================================================
-- user 8 is an SA of site B only: no permanent scope at A. Coverage rows are added here, after every delivery block above, so they cannot change an earlier result.
insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until, revoked_at) values
  (pg_temp.d(1), pg_temp.e(8), '2027-03-01', '2027-03-10', null),
  (pg_temp.d(1), pg_temp.e(8), '2027-04-01', '2027-04-10', now());
select ok(not public.seven_day_user_can_read(pg_temp.u(8), pg_temp.d(1), '2027-02-20'), 'dated cover: no permanent site and no coverage on the work date, not readable');
select ok(public.seven_day_user_can_read(pg_temp.u(8), pg_temp.d(1), '2027-03-05'), 'dated cover: valid coverage on the work date makes the site readable');
select ok(not public.seven_day_user_can_read(pg_temp.u(8), pg_temp.d(1), '2027-03-11'), 'dated cover: a work date after the coverage window is not readable');
select ok(not public.seven_day_user_can_read(pg_temp.u(8), pg_temp.d(1), '2027-04-05'), 'dated cover: revoked coverage does not make the site readable');
-- the role gate on the coverage arm: a login demoted to guard keeps its coverage row but not the right to read
update public.profiles set roles = array['guard'] where id = pg_temp.u(8);
select ok(not public.seven_day_user_can_read(pg_temp.u(8), pg_temp.d(1), '2027-03-05'), 'dated cover: valid coverage without the sa / supervisor role is not readable');
update public.profiles set roles = array['sa', 'supervisor'] where id = pg_temp.u(8);

-- ===== DAY 6: the notice before the 7th day ====================================================================================================
-- sites: 3 covered client (SA 2, supervisor 9) · 4 another client · 5 covered client with no SA · 6 covered client with no DTR filing start (the rest rule cannot be judged)
update public.profiles set roles = array['sa', 'supervisor'], status = 'active' where id = pg_temp.u(2);
update public.profiles set roles = array['supervisor'], status = 'active' where id = pg_temp.u(9);
insert into public.clients (id, name) values ('27300000-0000-4000-8000-0000000c0002', 'pgTAP SDD Other Client');
insert into public.detachments (id, name, area, city, client_id, start_date, dtr_filing_start_date) values
  (pg_temp.d(3), 'pgTAP SDD C', 'NCR', 'Pgtap City', '27300000-0000-4000-8000-0000000c0001', '2025-01-01', '2025-01-01'),
  (pg_temp.d(4), 'pgTAP SDD D', 'NCR', 'Pgtap City', '27300000-0000-4000-8000-0000000c0002', '2025-01-01', '2025-01-01'),
  (pg_temp.d(5), 'pgTAP SDD E', 'NCR', 'Pgtap City', '27300000-0000-4000-8000-0000000c0001', '2025-01-01', '2025-01-01'),
  (pg_temp.d(6), 'pgTAP SDD F', 'NCR', 'Pgtap City', '27300000-0000-4000-8000-0000000c0001', '2025-01-01', null);
set local session_replication_role = replica;
insert into public.employees (id, employee_type, status, user_id, linked_user_ids) values
  (pg_temp.e(2), 'sa', 'on_duty', pg_temp.u(2), '{}'), (pg_temp.e(9), 'supervisor', 'on_duty', pg_temp.u(9), '{}');
insert into public.employees (id, employee_type, status, linked_user_ids, full_name) select pg_temp.e(n), 'guard', 'on_duty', '{}'::uuid[], 'Sample, Guard ' || n from generate_series(41, 52) n;
-- guard, site, days ago of the latest duty, duty days, shift of the latest duty
create temp table pg_temp.streak (g int, det int, ago int, days int, shift text);
insert into pg_temp.streak values (41, 3, 0, 6, 'DS'), (42, 3, 1, 6, 'NS'), (43, 3, 1, 6, 'DS'), (44, 3, 0, 5, 'DS'), (45, 6, 0, 6, 'DS'),
  (46, 3, 0, 6, 'DS'), (47, 3, 0, 6, 'DS'), (48, 4, 0, 6, 'DS'), (49, 5, 0, 6, 'DS'), (50, 3, 0, 6, 'DS'), (51, 3, 1, 6, 'NS'), (52, 3, 0, 6, 'DS');
insert into public.dtr_entries (guard_id, detachment_id, work_date, status, shift)
select pg_temp.e(s.g), pg_temp.d(s.det), (now() at time zone 'Asia/Manila')::date - o, 'present', s.shift from pg_temp.streak s, generate_series(s.ago, s.ago + s.days - 1) o;
-- guard 41 has a filed rest day before the streak; the others are a filing gap (or, at site 6, unknown)
insert into public.dtr_entries (guard_id, detachment_id, work_date, status) values (pg_temp.e(41), pg_temp.d(3), (now() at time zone 'Asia/Manila')::date - 6, 'day_off');
set local session_replication_role = origin;
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  (pg_temp.d(3), pg_temp.e(2), 'Security Assistant'), (pg_temp.d(4), pg_temp.e(2), 'Security Assistant'), (pg_temp.d(6), pg_temp.e(2), 'Security Assistant'),
  (pg_temp.d(3), pg_temp.e(9), 'Detachment Commander');
-- guard 46: a returned advance request for the expected 7th day (the SA already asked) · guard 47: an expired one (it does not count)
insert into public.seven_day_submissions (id, reason_preset, reason_text, submitted_by_login, submitted_by_employee, submitted_by_employee_set, advance_request_id) values
  (pg_temp.sub(9), 'emergency', 'a valid justification', pg_temp.u(2), pg_temp.e(2), array[pg_temp.e(2)], '27300000-0000-4000-8000-0000000f0046'),
  (pg_temp.sub(10), 'emergency', 'a valid justification', pg_temp.u(2), pg_temp.e(2), array[pg_temp.e(2)], '27300000-0000-4000-8000-0000000f0047');
insert into public.seven_day_advance_requests (id, guard_id, expected_date, expected_streak_start, detachment_id, client_kind, status, current_submission_id)
select ('27300000-0000-4000-8000-0000000f00' || v.g)::uuid, pg_temp.e(v.g), (now() at time zone 'Asia/Manila')::date + 1, (now() at time zone 'Asia/Manila')::date - 5,
       pg_temp.d(3), 'mcdonalds', v.st, pg_temp.sub(v.s)
  from (values (46, 'returned', 9), (47, 'expired', 10)) v(g, st, s);
refresh materialized view public.v_dtr_consecutive_streaks;
-- guard 50: today's duty is corrected from site C to site A after the refresh, so the view still says C
set local session_replication_role = replica;
update public.dtr_entries set detachment_id = pg_temp.d(1) where guard_id = pg_temp.e(50) and work_date = (now() at time zone 'Asia/Manila')::date;
-- guard 51: last night's duty is corrected to a day shift · guard 52: today's duty is corrected to a day off (the shift is left as is, so only the status differs)
update public.dtr_entries set shift = 'DS' where guard_id = pg_temp.e(51) and work_date = (now() at time zone 'Asia/Manila')::date - 1;
update public.dtr_entries set status = 'day_off' where guard_id = pg_temp.e(52) and work_date = (now() at time zone 'Asia/Manila')::date;
set local session_replication_role = origin;
create function pg_temp.up() returns jsonb language sql as $$ select public.seven_day_notify_upcoming() $$;
create function pg_temp.warned(p_g int) returns uuid[] language sql as $$
  select coalesce(array_agg(recipient_id order by recipient_id), '{}'::uuid[]) from public.notifications where kind = 'seven_day.upcoming' and payload ->> 'guard_id' = pg_temp.e(p_g)::text $$;

select is(pg_temp.up(), '{"notices": 0, "guards": 0, "no_sa": 0}'::jsonb, 'day 6: nothing while the feature is not activated');
update public.seven_day_control set activated_at = now(), floor = '2026-12-01' where id;
update public.notification_registry set enabled = false where source = 'personal' and key = 'seven_day.upcoming';
select is(pg_temp.up(), '{"notices": 0, "guards": 0, "no_sa": 0, "disabled": true}'::jsonb, 'day 6: nothing while the notice is switched off');
update public.notification_registry set enabled = true where source = 'personal' and key = 'seven_day.upcoming';
select is(pg_temp.up(), '{"notices": 3, "guards": 4, "no_sa": 1}'::jsonb, 'day 6: the run reports its notices, its guards and the guard whose site has no SA');
select is(pg_temp.warned(41), array[pg_temp.u(2)], 'day 6: today''s duty reaches the site SA only, not the supervisor nor another site''s SA');
select is(pg_temp.warned(42), array[pg_temp.u(2)], 'day 6: a night duty dated yesterday is still running and is included');
-- guard 42 has no duty before this run (start evidence after_break, 20270314110000): the notice must not drop it
select is((select streak_start_evidence from public.v_dtr_duty_streak_current where guard_id = pg_temp.e(42)), 'after_break', 'day 6: the run of guard 42 starts after a break, and the notice above still reached the SA');
select is(pg_temp.warned(47), array[pg_temp.u(2)], 'day 6: an expired advance request does not silence the notice');
select is(pg_temp.warned(43), '{}'::uuid[], 'day 6: a day-shift row from yesterday is not included');
select is(pg_temp.warned(44), '{}'::uuid[], 'day 6: a 5th day makes no notice');
select is(pg_temp.warned(45), '{}'::uuid[], 'day 6: a streak whose start is unknown makes no notice');
select is(pg_temp.warned(46), '{}'::uuid[], 'day 6: an advance request already on the books for that date makes no notice');
select is(pg_temp.warned(48), '{}'::uuid[], 'day 6: a site of another client makes no notice');
select is(pg_temp.warned(50), '{}'::uuid[], 'day 6: a latest duty corrected to another site after the view refresh makes no notice to the old site');
select is(pg_temp.warned(51), '{}'::uuid[], 'day 6: a night duty corrected to a day shift after the view refresh makes no notice');
select is(pg_temp.warned(52), '{}'::uuid[], 'day 6: a latest duty corrected to a day off after the view refresh makes no notice');
select is((select payload - 'guard_id' from public.notifications where kind = 'seven_day.upcoming' and payload ->> 'guard_id' = pg_temp.e(41)::text),
          jsonb_build_object('event_id', 'upcoming:' || pg_temp.e(41) || ':' || ((now() at time zone 'Asia/Manila')::date + 1), 'guard_name', 'Sample, Guard 41', 'client_kind', 'mcdonalds',
                             'detachment_id', pg_temp.d(3), 'detachment_name', 'pgTAP SDD C', 'first_work_date', (now() at time zone 'Asia/Manila')::date + 1,
                             'last_work_date', (now() at time zone 'Asia/Manila')::date + 1, 'day_count', 1),
          'day 6: the notice names the guard, the site and the expected 7th day');
select is((pg_temp.up() ->> 'notices')::int, 0, 'day 6: the next run adds nothing');
select is((select count(*)::int from public.notifications where kind = 'seven_day.upcoming'), 3, 'day 6: still one notice per guard after two runs');
select ok(not has_function_privilege('anon', 'public.seven_day_notify_upcoming()', 'execute') and not has_function_privilege('authenticated', 'public.seven_day_notify_upcoming()', 'execute'),
          'grants: anon and authenticated cannot run the day-6 notices');
select ok(has_function_privilege('service_role', 'public.seven_day_notify_upcoming()', 'execute'), 'grants: service_role can run the day-6 notices');

-- ===== CHANGE: a waiting reason changed by its sender (20270330100000), through the real submit ==========================================
delete from public.notifications where kind like 'seven_day.%';
set local session_replication_role = replica;
insert into public.employees (id, employee_type, status, linked_user_ids, full_name) values (pg_temp.e(68), 'guard', 'on_duty', '{}'::uuid[], 'Sample, Guard 68');
set local session_replication_role = origin;
insert into public.seven_day_duties (id, guard_id, work_date, detachment_id, client_kind, shift, streak_start, streak_bounded, day_number, status, pending_since)
values (pg_temp.dut(41), pg_temp.e(68), '2027-08-07', pg_temp.d(1), 'mcdonalds', 'DS', '2027-08-01', true, 7, 'pending_sa', now());
select pg_temp.cur((select max(id) from public.seven_day_events));
-- the SA 1 sends a reason (the delivery itself refuses a signed-in caller, so the login is cleared again)
create function pg_temp.file(p_v int, p_text text) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(1), 'role', 'authenticated')::text, true);
  perform * from public.seven_day_submit(array[pg_temp.dut(41)], array[p_v], 'emergency', p_text);
  perform set_config('request.jwt.claims', '{}', true);
end $$;
select pg_temp.mk('chg1');
select pg_temp.file(1, 'the reason first sent');
select pg_temp.file(2, 'the reason changed before delivery');
select pg_temp.run();
select is((select string_agg(concat_ws('|', n.kind, n.payload ->> 'day_count', (n.payload -> 'event_ids')::text), ' + ') from public.notifications n where n.kind like 'seven_day.%' and n.recipient_id = pg_temp.u(4)),
          'seven_day.submitted|1|[' || (select v.id::text from public.seven_day_events v join public.seven_day_duties d on d.id = v.duty_id and d.current_submission_id = v.submission_id where d.id = pg_temp.dut(41)) || ']',
          'change before delivery: the approver gets one notice, about the new reason');
select pg_temp.file(3, 'the reason changed after delivery');
select pg_temp.run();
select is((select count(*)::int from public.notifications where kind = 'seven_day.submitted' and recipient_id = pg_temp.u(4)), 2, 'change after delivery: the approver is told again');

-- ===== GRANTS ================================================================================================================================
select ok(not has_function_privilege('anon', 'public.seven_day_deliver(int)', 'execute') and not has_function_privilege('authenticated', 'public.seven_day_deliver(int)', 'execute'),
          'grants: anon and authenticated cannot run the delivery');
select ok(has_function_privilege('service_role', 'public.seven_day_deliver(int)', 'execute'), 'grants: service_role can run the delivery');
select ok(has_function_privilege('service_role', 'public.seven_day_user_is_approver(uuid)', 'execute') and has_function_privilege('service_role', 'public.seven_day_user_is_site_sa(uuid, uuid)', 'execute')
          and has_function_privilege('service_role', 'public.seven_day_user_can_read(uuid, uuid, date)', 'execute'), 'grants: service_role can use the access helpers');
select ok(not has_function_privilege('authenticated', 'public.seven_day_user_is_approver(uuid)', 'execute') and not has_function_privilege('authenticated', 'public.seven_day_user_is_site_sa(uuid, uuid)', 'execute')
          and not has_function_privilege('anon', 'public.seven_day_user_can_read(uuid, uuid, date)', 'execute'), 'grants: no session role can use the access helpers');
select ok(not has_function_privilege('service_role', 'public.seven_day_deliver_group(text, bigint[])', 'execute') and not has_function_privilege('authenticated', 'public.seven_day_deliver_group(text, bigint[])', 'execute'),
          'grants: the private group routine is callable by no role');

-- ===== SAFEUPDATE ===========================================================================================================================
-- Production PostgREST sessions preload `safeupdate` (refuses an UPDATE with no WHERE, 21000); the cron calls the run through one. The library cannot be loaded here (the test role is not a superuser and
-- the image has no plugins dir), so the proof reads the stored body: every UPDATE of the single-row control table must carry a WHERE (`where id`), as in the other seven_day routines.
create temp table pg_temp.sdc_updates as
  select m[1] as stmt from pg_proc p, regexp_matches(p.prosrc, '(update\s+public\.seven_day_control[^;]*;)', 'gi') m
   where p.oid = 'public.seven_day_deliver(int)'::regprocedure;
select is((select count(*)::int from pg_temp.sdc_updates), 2, 'safeupdate: the delivery run updates the control row in two places (cursor, attempt count)');
select is((select count(*)::int from pg_temp.sdc_updates where stmt !~* '\mwhere\M'), 0, 'safeupdate: no control-row UPDATE in the delivery run lacks a WHERE, so a safeupdate session does not refuse it');

select * from finish();
rollback;
