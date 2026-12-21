-- Proof for the 7th-Day Duty reconcile (migration 20270221100200_seven_day_duty_reconcile.sql). Run by `supabase test db`. Everything rolls back; synthetic fixtures only.
-- The streak data is made through the supported path: guard_soundoffs inserts / deletes (the DTR derive triggers), then refresh_consecutive_streaks(), then seven_day_reconcile().
--
-- What each block catches (the production failure):
--   NOT-ACTIVE / PAUSED   a reconcile that writes before activation or while paused (a day-one history flood, or a pause that does not pause).
--   CREATE                a 7-day streak giving no row (or 9 days giving the wrong number), a pre-floor day getting a row, a day at a client outside McDonalds / Planet Sports getting one (it is counted instead).
--   NO-OP                 a second run with no source change touching rows, versions or events.
--   EXTEND                a streak extension (day 10) losing the approval of days 7-9, or not creating day 10.
--   SHRINK / VOID         a day voided on the first sighting of a gap (a < 60 min DTR blip), an approved day voided without an attributable event, a voided day keeping a live link.
--   BLIP                  a gap that closes within the hour changing anything (version, events).
--   RESTORE               a voided day that comes back keeping its old approval, or keeping a live link (payroll would pay it).
--   SITE                  a day moved to another site keeping its approval, losing the old link, or a merged-away site (chain of two) losing the approval.
--   ADVANCE               an advance request inherited by the wrong day, not inherited by a late-filed day 7, or expired on a missing / late DTR instead of a proven mismatch, a request past its grace still inherited, a later row expiring a request whose expected day is merely unfiled.
--   REPEAT                the third streak of a month flagged twice, or not at all.
--   OVERDUE               an overdue reminder written every hour, or not again for a new episode.
--   MASS VOID             a run voiding more than 25 days at once, unseen; the run result Cron Health reads.
--   ACL                   a session role (or a JWT-bearing caller) running reconcile.
begin;
create extension if not exists pgtap with schema extensions;
select plan(140);

create function pg_temp.t0() returns date language sql stable as $$ select (now() at time zone 'Asia/Manila')::date $$;
create function pg_temp.u() returns uuid language sql immutable as $$ select '27300000-0000-4000-8000-0000000a0001'::uuid $$;
create function pg_temp.g(n int) returns uuid language sql immutable as $$ select ('27300000-0000-4000-8000-0000000b' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.d(n int) returns uuid language sql immutable as $$ select ('27300000-0000-4000-8000-0000000d' || lpad(n::text, 4, '0'))::uuid $$;
-- soundoff starts for guard g at site s on the days today - from_off ... today - to_off (from_off >= to_off)
create function pg_temp.days(g int, s int, from_off int, to_off int) returns void language plpgsql as $$
begin
  insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at)
  select pg_temp.g(g), pg_temp.u(), pg_temp.d(s), 'DS', 'start', ((pg_temp.t0() - o) + time '09:00') at time zone 'Asia/Manila'
    from generate_series(from_off, to_off, -1) o;
end $$;
create function pg_temp.dayson(g int, s int, d1 date, d2 date) returns void language plpgsql as $$
begin
  insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at)
  select pg_temp.g(g), pg_temp.u(), pg_temp.d(s), 'DS', 'start', (t.x::date + time '09:00') at time zone 'Asia/Manila'
    from generate_series(d1::timestamp, d2::timestamp, interval '1 day') t(x);
end $$;
create function pg_temp.ms() returns date language sql stable as $$ select date_trunc('month', pg_temp.t0() - interval '1 month')::date $$;
create temp table kv (k text primary key, v text);
create function pg_temp.undo(g int, off int) returns void language sql as $$
  delete from public.guard_soundoffs where guard_id = pg_temp.g(g) and (submitted_at at time zone 'Asia/Manila')::date = pg_temp.t0() - off $$;
-- refresh the matview (forcing the signature check to see a change) and reconcile; the answer lands in last_run
create temp table last_run as select * from public.seven_day_reconcile('recent') where false;
create function pg_temp.run(p_mode text default 'recent', p_allow boolean default false) returns void language plpgsql as $$
begin
  delete from public.app_settings where key = 'matview_refresh.v_dtr_consecutive_streaks';
  perform public.refresh_consecutive_streaks();
  delete from last_run;
  insert into last_run select * from public.seven_day_reconcile(p_mode, p_allow);
end $$;
create function pg_temp.duty(g int, off int) returns uuid language sql stable as $$
  select id from public.seven_day_duties where guard_id = pg_temp.g(g) and work_date = pg_temp.t0() - off $$;
create function pg_temp.st(g int, off int) returns text language sql stable as $$
  select status || ':' || version from public.seven_day_duties where guard_id = pg_temp.g(g) and work_date = pg_temp.t0() - off $$;
create function pg_temp.nev(g int, off int, ev text) returns bigint language sql stable as $$
  select count(*) from public.seven_day_events where duty_id = pg_temp.duty(g, off) and event = ev $$;
create function pg_temp.live(g int, off int) returns bigint language sql stable as $$
  select count(*) from public.seven_day_duty_links where duty_id = pg_temp.duty(g, off) and superseded_at is null $$;
create function pg_temp.state() returns text language sql stable as $$
  select md5(coalesce((select string_agg(id::text || status || version || coalesce(missing_since::text, '-') || coalesce(detachment_id::text, ''), ',' order by id) from public.seven_day_duties), '')
          || (select count(*)::text from public.seven_day_events) || (select count(*)::text from public.seven_day_duty_links)) $$;
create function pg_temp.st_sql(p_sql text) returns text language plpgsql as $$ begin execute p_sql; return 'ok'; exception when others then return sqlstate; end $$;
-- an approved day, as the write routines leave it (submission, decision, live link)
create function pg_temp.approve(g int, off int) returns void language plpgsql as $$
declare v_sub uuid := gen_random_uuid(); v_dec uuid := gen_random_uuid(); v_d public.seven_day_duties;
begin
  select * into v_d from public.seven_day_duties where id = pg_temp.duty(g, off);
  insert into public.seven_day_submissions (id, reason_preset, reason_text, submitted_by_login) values (v_sub, 'emergency', 'a valid justification', pg_temp.u());
  insert into public.seven_day_decisions (id, submission_id, outcome, decided_by_login) values (v_dec, v_sub, 'approved', pg_temp.u());
  insert into public.seven_day_duty_links (duty_id, submission_id, decision_id, work_date, detachment_id_snapshot, detachment_name_snapshot, client_kind_snapshot, day_number_snapshot, streak_start_snapshot, shift_snapshot)
  values (v_d.id, v_sub, v_dec, v_d.work_date, v_d.detachment_id, 'snapshot', v_d.client_kind, v_d.day_number, v_d.streak_start, v_d.shift);
  update public.seven_day_duties set status = 'approved', pending_since = null, current_submission_id = v_sub, current_decision_id = v_dec, version = version + 1 where id = v_d.id;
end $$;
-- an advance request for guard g expecting day 7 on today - exp_off at site s, in the given status
create function pg_temp.adv(g int, s int, exp_off int, p_status text) returns uuid language plpgsql as $$
declare v_req uuid := gen_random_uuid(); v_sub uuid := gen_random_uuid(); v_dec uuid := gen_random_uuid(); v_exp date := pg_temp.t0() - exp_off;
begin
  insert into public.seven_day_submissions (id, reason_preset, reason_text, submitted_by_login, advance_request_id) values (v_sub, 'emergency', 'a valid advance reason', pg_temp.u(), v_req);
  if p_status in ('approved', 'returned', 'rejected') then
    insert into public.seven_day_decisions (id, submission_id, outcome, note, decided_by_login)
    values (v_dec, v_sub, p_status, case when p_status = 'approved' then null else 'a valid decision note' end, pg_temp.u());
  end if;
  insert into public.seven_day_advance_requests (id, guard_id, expected_date, expected_streak_start, detachment_id, client_kind, status, current_submission_id, current_decision_id)
  values (v_req, pg_temp.g(g), v_exp, v_exp - 6, pg_temp.d(s), 'mcdonalds', p_status, v_sub, case when p_status in ('approved', 'returned', 'rejected') then v_dec end);
  return v_req;
end $$;

-- ---- fixtures ---------------------------------------------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values (pg_temp.u(), 'pgtap-sdr@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.clients (id, name) values ('27300000-0000-4000-8000-0000000c0001', 'McDonalds'), ('27300000-0000-4000-8000-0000000c0002', 'Some Other Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  (pg_temp.d(1), 'pgTAP SDR A', 'NCR', 'Pgtap City', '27300000-0000-4000-8000-0000000c0001', '2025-01-01'),
  (pg_temp.d(2), 'pgTAP SDR B', 'NCR', 'Pgtap City', '27300000-0000-4000-8000-0000000c0001', '2025-01-01'),
  (pg_temp.d(3), 'pgTAP SDR other client', 'NCR', 'Pgtap City', '27300000-0000-4000-8000-0000000c0002', '2025-01-01');
insert into public.employees (id, employee_type, status, linked_user_ids) select pg_temp.g(n), 'guard', 'on_duty', '{}'::uuid[] from generate_series(1, 60) n;

-- ===== NOT ACTIVE: nothing is written before activation =============================================================================
select pg_temp.days(1, 1, 12, 6);
select pg_temp.run();
select is((select ran from last_run), false, 'not active: reconcile reports ran = false (FAILS IF it works before activation)');
select is((select count(*) from public.seven_day_duties), 0::bigint, 'not active: no duty row is written (FAILS IF a day-one flood is possible before the switch)');
update public.seven_day_control set activated_at = now(), floor = pg_temp.t0() - 70;

-- ===== CREATE ========================================================================================================================
select pg_temp.days(2, 1, 14, 6);   -- 9 days
select pg_temp.days(3, 1, 20, 12);  -- 9 days (days 7-9 at offsets 14, 13, 12)
select pg_temp.days(4, 1, 18, 9);   -- 10 days (days 7-10 at offsets 12..9)
select pg_temp.days(5, 1, 12, 6);   -- 7 days
select pg_temp.days(7, 1, 13, 6);   -- 8 days at A (days 7, 8 at offsets 7, 6)
select pg_temp.days(8, 1, 13, 6);   -- 8 days at A
select pg_temp.days(9, 3, 12, 5);   -- 8 days at a client outside the two
select pg_temp.run();
select is((select ran from last_run), true, 'active: reconcile ran');
select is((select created from last_run), 16, 'create: 1 + 3 + 3 + 4 + 1 + 2 + 2 = 16 days of 7th-and-later duty become rows (FAILS IF a streak gives the wrong number of rows)');
select is((select skipped_unmapped from last_run), 2, 'unmapped: the 2 days (7, 8) at a client outside McDonalds / Planet Sports are counted, not stored');
select is((select count(*) from public.seven_day_duties where guard_id = pg_temp.g(9)), 0::bigint, 'unmapped: no row for the other client''s guard');
select is((select count(*) from public.seven_day_duties where guard_id = pg_temp.g(1)), 1::bigint, 'create: a 7-day streak gives exactly one row (day 7)');
select is((select count(*) from public.seven_day_duties where guard_id = pg_temp.g(2)), 3::bigint, 'create: a 9-day streak gives 3 rows (days 7-9)');
select is(pg_temp.st(1, 6), 'pending_sa:1', 'create: the new day is pending_sa, version 1');
select ok((select pending_since is not null and day_number = 7 and client_kind = 'mcdonalds' and streak_start = pg_temp.t0() - 12 and streak_bounded is not null from public.seven_day_duties where id = pg_temp.duty(1, 6)),
  'create: pending_since is set and the streak facts (day 7, client, derived streak start) are stored');
select is(pg_temp.nev(1, 6, 'created'), 1::bigint, 'create: one created event per new day');
select is((select count(*) from public.seven_day_duties where work_date < (select floor from public.seven_day_control)), 0::bigint, 'floor: no row before the floor');

-- ===== NO-OP =========================================================================================================================
insert into kv select 's_before', pg_temp.state();
select pg_temp.run();
select is((select created + voided + restored + site_changed + site_merged + evidence_changed + advance_applied + repeat_flagged from last_run), 0, 'no-op: a second run changes nothing (FAILS IF every refresh churns rows)');
select is(pg_temp.state(), (select v from kv where k = 's_before'), 'no-op: rows, versions, links and events are byte-identical after the second run');

-- ===== EXTEND (approve 7-9, then day 10) =============================================================================================
select pg_temp.approve(3, 14); select pg_temp.approve(3, 13); select pg_temp.approve(3, 12);
select pg_temp.days(3, 1, 11, 11);
select pg_temp.run();
select is((select created from last_run), 1, 'extend: day 10 is created');
select is(pg_temp.st(3, 11), 'pending_sa:1', 'extend: day 10 is pending_sa');
select is(pg_temp.st(3, 14) || ' ' || pg_temp.st(3, 13) || ' ' || pg_temp.st(3, 12), 'approved:2 approved:2 approved:2',
  'extend: days 7-9 stay approved at the same version (FAILS IF an extension re-opens or rewrites approved days)');
select is((select count(*) from public.seven_day_duty_links where duty_id in (pg_temp.duty(3, 14), pg_temp.duty(3, 13), pg_temp.duty(3, 12)) and superseded_at is null), 3::bigint,
  'extend: the three live links are untouched');

-- ===== SHRINK -> missing clock -> VOID (60 min) ======================================================================================
select pg_temp.approve(4, 12);
select pg_temp.undo(4, 15);   -- day 4 of the streak disappears: the run falls under 7
select pg_temp.run();
select is((select voided from last_run), 0, 'shrink: nothing is voided on the first sighting of the gap (FAILS IF a DTR blip voids days)');
select is((select count(*) from public.seven_day_duties where guard_id = pg_temp.g(4) and status <> 'void' and missing_since is not null), 4::bigint, 'shrink: the four days start their missing clock');
select is(pg_temp.st(4, 12), 'approved:2', 'shrink: the approved day is untouched while the clock runs');
update public.seven_day_duties set missing_since = now() - interval '59 minutes' where guard_id = pg_temp.g(4);
select pg_temp.run();
select is((select voided from last_run), 0, 'shrink: 59 minutes of absence voids nothing');
update public.seven_day_duties set missing_since = now() - interval '2 hours' where guard_id = pg_temp.g(4);
select pg_temp.run();
select is((select voided from last_run), 4, 'void: after 60 minutes the four days are voided');
select is(pg_temp.st(4, 12), 'void:3', 'void: the approved day is void, version bumped');
select ok((select e.from_status = 'approved' and e.to_status = 'void' and e.submission_id is not null and e.decision_id is not null
             from public.seven_day_events e where e.duty_id = pg_temp.duty(4, 12) and e.event = 'voided'),
  'void: the voided event names the approved state AND the submission and decision it voided (FAILS IF a correction cannot be traced to who approved it)');
select is((select superseded_reason from public.seven_day_duty_links where duty_id = pg_temp.duty(4, 12)), 'voided', 'void: the link is superseded with reason voided and kept');
select is(pg_temp.live(4, 12), 0::bigint, 'void: no live link remains on a void day (FAILS IF payroll still sees an approval)');
select ok((select current_submission_id is null and current_decision_id is null and pending_since is null and missing_since is null from public.seven_day_duties where id = pg_temp.duty(4, 12)),
  'void: the current ids and the clocks are cleared');

-- ===== RESTORE =======================================================================================================================
select pg_temp.days(4, 1, 15, 15);
select pg_temp.run();
select is((select restored from last_run), 4, 'restore: the four voided days come back');
select is(pg_temp.st(4, 12), 'pending_sa:4', 'restore: fresh pending_sa (the old approval is not kept), version bumped');
select ok((select pending_since is not null from public.seven_day_duties where id = pg_temp.duty(4, 12)), 'restore: a fresh pending_since is set');
select is(pg_temp.live(4, 12), 0::bigint, 'restore: no live link (payroll excludes the day until it is approved again)');
select is(pg_temp.nev(4, 12, 'restored'), 1::bigint, 'restore: a restored event is written');

-- ===== BLIP: a gap that closes inside the hour changes nothing ======================================================================
select pg_temp.undo(5, 12);
select pg_temp.run();
select is((select voided from last_run), 0, 'blip: a gap voids nothing at once');
select ok((select missing_since is not null from public.seven_day_duties where id = pg_temp.duty(5, 6)), 'blip: the clock is running');
select pg_temp.days(5, 1, 12, 12);
select pg_temp.run();
select ok((select missing_since is null from public.seven_day_duties where id = pg_temp.duty(5, 6)), 'blip: the clock is cleared when the day comes back');
select is(pg_temp.st(5, 6), 'pending_sa:1', 'blip: version unchanged (FAILS IF a blip leaves a trace on the day)');
select is((select count(*) from public.seven_day_events where duty_id = pg_temp.duty(5, 6)), 1::bigint, 'blip: no event beyond created');

-- ===== SITE CHANGE + EVIDENCE =========================================================================================================
select pg_temp.run();
select pg_temp.approve(7, 7);
select pg_temp.undo(7, 7);
select pg_temp.days(7, 2, 7, 7);   -- the same date, now at site B
select pg_temp.run();
select is((select site_changed from last_run), 1, 'site change: one day moved to another site');
select is(pg_temp.st(7, 7), 'pending_sa:3', 'site change: back to pending_sa (approval not kept), version bumped');
select is((select detachment_id from public.seven_day_duties where id = pg_temp.duty(7, 7)), pg_temp.d(2), 'site change: the day is at site B now');
select ok((select l.superseded_reason = 'site_changed' and l.detachment_id_snapshot = pg_temp.d(1) from public.seven_day_duty_links l where l.duty_id = pg_temp.duty(7, 7)),
  'site change: the old link is kept, superseded as site_changed, with the old site as its snapshot');
select ok((select e.from_status = 'approved' and e.submission_id is not null from public.seven_day_events e where e.duty_id = pg_temp.duty(7, 7) and e.event = 'site_changed'),
  'site change: the event names the approval it replaced');
select is(pg_temp.st(7, 6), 'pending_sa:1', 'site change: the neighbouring day at A is untouched');

-- ===== MERGE (chain of two) ==========================================================================================================
select pg_temp.run();
select pg_temp.approve(8, 7);
update public.seven_day_duties set detachment_id = '27300000-0000-4000-8000-0000000e0001' where id = pg_temp.duty(8, 7);   -- a store that was merged away (no row, no FK)
update public.seven_day_duties set detachment_id = '27300000-0000-4000-8000-0000000e0003' where id = pg_temp.duty(8, 6);   -- a store gone with NO merge record
insert into public.detachment_merges (src_id, src_snapshot, dst_id) values
  ('27300000-0000-4000-8000-0000000e0001', '{}', '27300000-0000-4000-8000-0000000e0002'),
  ('27300000-0000-4000-8000-0000000e0002', '{}', pg_temp.d(1));
select pg_temp.run();
select is((select site_merged from last_run), 1, 'merge: the day whose store was merged away (two hops) is re-pointed');
select is(pg_temp.st(8, 7), 'approved:3', 'merge: the approval is kept (version bumped)');
select is(pg_temp.live(8, 7), 1::bigint, 'merge: the live link is kept');
select is((select detachment_id from public.seven_day_duties where id = pg_temp.duty(8, 7)), pg_temp.d(1), 'merge: the day is at the kept site');
select is(pg_temp.nev(8, 7, 'site_merged'), 1::bigint, 'merge: a site_merged event is written');
select is(pg_temp.nev(8, 6, 'site_merged'), 0::bigint, 'merge: a gone store with no merge record is NOT treated as a merge');
select is(pg_temp.nev(8, 6, 'site_changed'), 1::bigint, 'merge: ... it is a site change on the pending day (its source is at another store now: the new site must be told, see PENDING SITE below)');

-- ===== PENDING DAY MOVES SITE (#267) ================================================================================================
-- guard 57: day 7 still pending_sa at A, its source moves to B (SA 2 of A, SA 3 of B). guard 58: a pending day at A whose stored streak facts differ from the source (same site).
-- FAILS IF a pending day that moves site is only an evidence_changed (delivery never sends it: the new site's SAs hear nothing), or if the move restarts the day's wait / counts the same-site fix as a site change.
insert into auth.users (id, email, aud, role) values
  ('27300000-0000-4000-8000-0000000a0002', 'pgtap-sdr-sa-a@pgtap.invalid', 'authenticated', 'authenticated'),
  ('27300000-0000-4000-8000-0000000a0003', 'pgtap-sdr-sa-b@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['sa', 'supervisor'], status = 'active' where id in ('27300000-0000-4000-8000-0000000a0002', '27300000-0000-4000-8000-0000000a0003');
set local session_replication_role = replica;
insert into public.employees (id, employee_type, status, user_id, linked_user_ids) values
  ('27300000-0000-4000-8000-0000000b0902', 'sa', 'on_duty', '27300000-0000-4000-8000-0000000a0002', '{}'),
  ('27300000-0000-4000-8000-0000000b0903', 'sa', 'on_duty', '27300000-0000-4000-8000-0000000a0003', '{}');
set local session_replication_role = origin;
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  (pg_temp.d(1), '27300000-0000-4000-8000-0000000b0902', 'Security Assistant'), (pg_temp.d(2), '27300000-0000-4000-8000-0000000b0903', 'Security Assistant');
select pg_temp.days(57, 1, 12, 6);
select pg_temp.days(58, 1, 12, 6);
select pg_temp.run();
update public.seven_day_duties set pending_since = now() - interval '5 hours' where id = pg_temp.duty(57, 6);
insert into kv select 'ps57', pending_since::text from public.seven_day_duties where id = pg_temp.duty(57, 6);
update public.seven_day_duties set streak_start = streak_start - 1, day_number = day_number + 1 where id = pg_temp.duty(58, 6);
update public.seven_day_control set delivered_through_event_id = (select max(id) from public.seven_day_events);
select pg_temp.undo(57, 6);
select pg_temp.days(57, 2, 6, 6);   -- the same date, now at site B
select pg_temp.run();
select is((select site_changed from last_run), 1, 'pending site: the pending day that moved to B counts as ONE site change');
select is((select evidence_changed from last_run), 1, 'pending site: the same-site streak fix counts as one evidence change, not a site change');
select ok((select d.status = 'pending_sa' and d.version = 2 and d.detachment_id = pg_temp.d(2) and d.pending_since::text = (select v from kv where k = 'ps57') and d.current_submission_id is null
             from public.seven_day_duties d where d.id = pg_temp.duty(57, 6)),
  'pending site: the day is at B, still pending_sa with its ORIGINAL pending_since (a site move does not restart the wait), version bumped once');
select ok((select e.from_status = 'pending_sa' and e.to_status = 'pending_sa' and e.detachment_id = pg_temp.d(2) from public.seven_day_events e where e.duty_id = pg_temp.duty(57, 6) and e.event = 'site_changed'),
  'pending site: ONE site_changed event, pending_sa to pending_sa, at the new site');
select is(pg_temp.nev(57, 6, 'site_changed'), 1::bigint, 'pending site: exactly one site_changed event for the day');
select is(pg_temp.nev(57, 6, 'evidence_changed'), 0::bigint, 'pending site: and no evidence_changed event beside it');
select is(pg_temp.st(58, 6), 'pending_sa:2', 'same-site fix: the stored streak facts are corrected (version bumped)');
select is(pg_temp.nev(58, 6, 'evidence_changed') || '/' || pg_temp.nev(58, 6, 'site_changed'), '1/0', 'same-site fix (deny): a pending day whose streak facts changed at the SAME site stays evidence_changed only');
create temp table sd_deliver as select public.seven_day_deliver(200) as j;
select is((select count(*) from public.notifications where kind = 'seven_day.site_changed' and recipient_id = '27300000-0000-4000-8000-0000000a0003'), 1::bigint,
  'pending site: the SA of the NEW site gets a seven_day.site_changed notice from delivery');
select is((select count(*) from public.notifications where kind like 'seven_day.%' and recipient_id = '27300000-0000-4000-8000-0000000a0002'), 0::bigint,
  'pending site (deny): the SA of the old site only is told nothing, and neither is anyone for the same-site fix (evidence_changed is not delivered)');
select is((select count(*) from public.notifications where kind = 'seven_day.site_changed'), 1::bigint, 'pending site: exactly one site_changed notice went out in total');

-- ===== ADVANCE REQUESTS ==============================================================================================================
insert into kv select 'r_late', pg_temp.adv(12, 1, 5, 'approved')::text;
insert into kv select 'r_exact', pg_temp.adv(11, 1, 4, 'approved')::text;
insert into kv select 'r_day8', pg_temp.adv(13, 1, 4, 'approved')::text;
insert into kv select 'r_site', pg_temp.adv(14, 1, 4, 'approved')::text;
insert into kv select 'r_expd', pg_temp.adv(15, 1, 9, 'approved')::text;
insert into kv select 'r_open', pg_temp.adv(16, 1, 7, 'approved')::text;
select pg_temp.days(11, 1, 10, 4);   -- exactly the expected day 7 (streak start today-10, day 7 on today-4)
select pg_temp.days(13, 1, 11, 4);   -- one day longer: the day on the expected date is day 8
select pg_temp.days(14, 2, 10, 4);   -- the right dates at ANOTHER site
select pg_temp.run();
select is((select advance_applied from last_run), 1, 'advance: exactly one request was applied (the exact match)');
select is(pg_temp.st(11, 4), 'approved:1', 'advance: the exact-match day 7 is APPROVED at version 1 (inherited)');
select ok((select q.status = 'used' and q.applied_duty_id = pg_temp.duty(11, 4) from public.seven_day_advance_requests q where q.id = (select v::uuid from kv where k = 'r_exact')), 'advance: the request is used and points at the day');
select ok((select l.submission_id = q.current_submission_id and l.decision_id = q.current_decision_id from public.seven_day_duty_links l, public.seven_day_advance_requests q
            where l.duty_id = pg_temp.duty(11, 4) and l.superseded_at is null and q.id = (select v::uuid from kv where k = 'r_exact')), 'advance: the day is linked to the request''s submission and decision');
select is(pg_temp.nev(11, 4, 'advance_applied'), 1::bigint, 'advance: an advance_applied event is written');
select is(pg_temp.st(13, 4), 'pending_sa:1', 'advance: a day 8 on the expected date does not inherit (FAILS IF day_number is not checked)');
select is(pg_temp.st(14, 4), 'pending_sa:1', 'advance: the right day at another site does not inherit');
select is((select status from public.seven_day_advance_requests where id = (select v::uuid from kv where k = 'r_day8')), 'approved', 'advance: reconcile does not expire a mismatching request (the hourly job decides)');
-- hourly: proven mismatch, grace, still open
create temp table hr as select * from public.seven_day_hourly();
select is((select ran from hr), true, 'hourly: ran');
select is((select expired from hr), 3, 'hourly: the day-8 request, the other-site request and the request past the grace week expire; the other two do not');
select is((select status from public.seven_day_advance_requests where id = (select v::uuid from kv where k = 'r_day8')), 'expired', 'advance: day_number 8 -> expired (proven mismatch)');
select is((select status from public.seven_day_advance_requests where id = (select v::uuid from kv where k = 'r_site')), 'expired', 'advance: another site -> expired');
select is((select status from public.seven_day_advance_requests where id = (select v::uuid from kv where k = 'r_expd')), 'expired', 'advance: late request -> expired');
select is((select status from public.seven_day_advance_requests where id = (select v::uuid from kv where k = 'r_open')), 'approved', 'advance: inside the grace window with no DTR data it stays open (FAILS IF a late DTR filing kills the request)');
select is((select status from public.seven_day_advance_requests where id = (select v::uuid from kv where k = 'r_late')), 'approved', 'advance: a request with no streak data yet stays open');
select ok((select e.from_status = 'approved' and e.to_status = 'expired' and e.submission_id is not null from public.seven_day_events e where e.advance_request_id = (select v::uuid from kv where k = 'r_day8') and e.event = 'expired'), 'advance: the expiry is an event naming the state it ended');
-- late-filed day 7 inside the grace window inherits the approval
select pg_temp.days(12, 1, 11, 5);
select pg_temp.run();
select is(pg_temp.st(12, 5), 'approved:1', 'advance: a late-filed day 7 inherits the approved request inside the grace window (Review Focus 5)');
select is((select status from public.seven_day_advance_requests where id = (select v::uuid from kv where k = 'r_late')), 'used', 'advance: that request is used');
select is((select expired from public.seven_day_hourly()), 0, 'hourly: a second run expires nothing more');
-- a LATER row with the expected date still unfiled is no proof of a mismatch (guard 25: days 1-6, day 7 unfiled, then one row after it); a request past its grace never matches (guard 26)
insert into kv select 'r_gap', pg_temp.adv(25, 1, 4, 'approved')::text;
insert into kv select 'r_past', pg_temp.adv(26, 1, 9, 'approved')::text;
select pg_temp.days(25, 1, 10, 5);
select pg_temp.days(25, 1, 3, 3);
select pg_temp.days(26, 1, 15, 9);   -- day 7 on the expected date, filed after the grace week and before the hourly job ran
select pg_temp.run();
select is(pg_temp.st(26, 9), 'pending_sa:1', 'advance: a request past its grace week is not inherited even before the hourly expiry ran (FAILS IF the match ignores the deadline the expiry applies)');
select is((select expired from public.seven_day_hourly()), 1, 'hourly: only the request past its grace expires; a later row with the expected day unfiled proves nothing (FAILS IF any later row expires the request)');
select is((select status from public.seven_day_advance_requests where id = (select v::uuid from kv where k = 'r_gap')), 'approved', 'advance: the request whose expected day is still unfiled stays approved');
select pg_temp.days(25, 1, 4, 4);   -- the expected day is filed late
select pg_temp.run();
select is(pg_temp.st(25, 4), 'approved:1', 'advance: the day 7 filed late inherits the approval (FAILS IF a later row expired the request first)');

-- ===== REPEAT (third streak of a PHT month) ==========================================================================================
select pg_temp.dayson(10, 1, pg_temp.ms(), pg_temp.ms() + 6);
select pg_temp.run('full');
select is((select count(*) from public.seven_day_events where event = 'repeat' and guard_id = pg_temp.g(10)), 0::bigint, 'repeat: one streak is no flag');
select pg_temp.dayson(10, 1, pg_temp.ms() + 8, pg_temp.ms() + 14);
select pg_temp.run('full');
select is((select count(*) from public.seven_day_events where event = 'repeat' and guard_id = pg_temp.g(10)), 0::bigint, 'repeat: two streaks are no flag');
select pg_temp.dayson(10, 1, pg_temp.ms() + 16, pg_temp.ms() + 22);
select pg_temp.run('full');
select is((select count(*) from public.seven_day_events where event = 'repeat' and guard_id = pg_temp.g(10) and event_month = pg_temp.ms()), 1::bigint, 'repeat: the third streak of the month writes ONE repeat event');
select is((select repeat_flagged from last_run), 1, 'repeat: reconcile reports it');
select pg_temp.run('full');
select is((select count(*) from public.seven_day_events where event = 'repeat' and guard_id = pg_temp.g(10)), 1::bigint, 'repeat: running again never writes a second one (FAILS IF every run re-flags the guard)');

-- a correction inside a second streak must not count a third one (guard 27: two streaks, the second 8 days; its first day is removed)
select pg_temp.dayson(27, 1, pg_temp.ms(), pg_temp.ms() + 6);
select pg_temp.dayson(27, 1, pg_temp.ms() + 8, pg_temp.ms() + 15);
select pg_temp.run('full');
delete from public.guard_soundoffs where guard_id = pg_temp.g(27) and (submitted_at at time zone 'Asia/Manila')::date = pg_temp.ms() + 8;
select pg_temp.run('full');
select ok((select d.missing_since is not null and d.status = 'pending_sa' from public.seven_day_duties d where d.guard_id = pg_temp.g(27) and d.work_date = pg_temp.ms() + 14),
  'repeat: setup, the former day 7 of the shortened streak waits out its clock');
select is((select count(*) from public.seven_day_events where event = 'repeat' and guard_id = pg_temp.g(27)), 0::bigint, 'repeat: a corrected second streak is no third streak (FAILS IF days awaiting void are counted next to the corrected streak)');
select pg_temp.dayson(27, 1, pg_temp.ms() + 8, pg_temp.ms() + 8);   -- the day comes back: nothing stays on the missing clock for the mass-void block
select pg_temp.run('full');

-- a day that comes back inside its clock must put its month back among the candidates (guard 28: streak B loses its day 7 for a while, a third streak appears meanwhile, then B's day returns)
-- (the whole file is one transaction, so the rows are backdated to stand for the earlier runs)
select pg_temp.dayson(28, 1, pg_temp.ms(), pg_temp.ms() + 6);
select pg_temp.dayson(28, 1, pg_temp.ms() + 8, pg_temp.ms() + 14);
select pg_temp.run('full');
delete from public.guard_soundoffs where guard_id = pg_temp.g(28) and (submitted_at at time zone 'Asia/Manila')::date = pg_temp.ms() + 14;
select pg_temp.run('full');
select pg_temp.dayson(28, 1, pg_temp.ms() + 16, pg_temp.ms() + 22);
update public.seven_day_duties set created_at = now() - interval '1 day', updated_at = now() - interval '1 day' where guard_id = pg_temp.g(28);
select pg_temp.run('full');
select is((select count(*) from public.seven_day_events where event = 'repeat' and guard_id = pg_temp.g(28)), 0::bigint, 'repeat: while one streak waits on its clock only two streaks count, no flag yet');
select pg_temp.dayson(28, 1, pg_temp.ms() + 14, pg_temp.ms() + 14);
update public.seven_day_duties set created_at = now() - interval '1 day', updated_at = now() - interval '1 day' where guard_id = pg_temp.g(28);
select pg_temp.run('full');
select is((select count(*) from public.seven_day_events where event = 'repeat' and guard_id = pg_temp.g(28)), 1::bigint, 'repeat: the day coming back inside its clock completes the third streak and the flag is written (FAILS IF a returning day does not make its month a candidate)');

-- ===== recent vs full window ==========================================================================================================
select pg_temp.dayson(21, 1, pg_temp.t0() - 56, pg_temp.t0() - 50);
select pg_temp.run('recent');
select is((select count(*) from public.seven_day_duties where guard_id = pg_temp.g(21)), 0::bigint, 'window: a day 50 days back is outside the 45-day recent window');
select pg_temp.run('full');
select is((select count(*) from public.seven_day_duties where guard_id = pg_temp.g(21)), 1::bigint, 'window: the full run reaches back to the floor');

-- ===== OVERDUE (hourly) ==============================================================================================================
update public.seven_day_duties set pending_since = now() - interval '49 hours' where id = pg_temp.duty(1, 6);
select is((select overdue_queued from public.seven_day_hourly()), 1, 'overdue: a day pending for more than 48 h gets one overdue event');
select is((select overdue_queued from public.seven_day_hourly()), 0, 'overdue: the next run writes none for the same episode (FAILS IF reminders repeat every hour)');
update public.seven_day_duties set pending_since = now() - interval '50 hours' where id = pg_temp.duty(1, 6);   -- a new episode (returned / restored)
select is((select overdue_queued from public.seven_day_hourly()), 1, 'overdue: a new episode (new pending_since) is reminded again');
select is(pg_temp.nev(1, 6, 'overdue'), 2::bigint, 'overdue: two episodes, two events');
update public.seven_day_duties set pending_since = now() where id = pg_temp.duty(1, 6);

-- ===== PAUSED ========================================================================================================================
update public.seven_day_control set reconcile_paused = true;
select pg_temp.days(17, 1, 8, 2);
select pg_temp.run();
select is((select ran from last_run), false, 'paused: reconcile does nothing');
select is((select count(*) from public.seven_day_duties where guard_id = pg_temp.g(17)), 0::bigint, 'paused: no row is created while paused');
update public.seven_day_duties set pending_since = now() - interval '60 hours' where id = pg_temp.duty(2, 6);
select is((select ran from public.seven_day_hourly()), false, 'paused: the hourly job does nothing either (no overdue events, no expiry)');
update public.seven_day_duties set pending_since = now() where id = pg_temp.duty(2, 6);
update public.seven_day_control set reconcile_paused = false;
select pg_temp.run('full');
select is((select count(*) from public.seven_day_duties where guard_id = pg_temp.g(17)), 1::bigint, 'paused: resuming with a full run catches up');

-- ===== REFRESH BUMP + TICK ===========================================================================================================
insert into kv select 'gen0', refresh_generation::text from public.seven_day_control;
delete from public.app_settings where key = 'matview_refresh.v_dtr_consecutive_streaks';
select public.refresh_consecutive_streaks();
select is((select refresh_generation from public.seven_day_control), (select v::bigint from kv where k = 'gen0') + 1, 'refresh: a refreshed run bumps refresh_generation by one');
select public.refresh_consecutive_streaks();   -- the signature has not moved now: the unchanged exit
select is((select refresh_generation from public.seven_day_control), (select v::bigint from kv where k = 'gen0') + 1, 'refresh: the unchanged exit does NOT bump (FAILS IF every 5 minutes triggers a reconcile)');
select ok((select p.prosecdef and p.proconfig = array['search_path=public'] and p.prosrc not like '%seven_day_reconcile%' from pg_proc p where p.oid = 'public.refresh_consecutive_streaks()'::regprocedure),
  'refresh: still DEFINER with search_path=public, and the body never calls reconcile (FAILS IF a reconcile failure can roll the refresh back)');
select ok(has_function_privilege('service_role', 'public.refresh_consecutive_streaks()', 'execute') and not has_function_privilege('authenticated', 'public.refresh_consecutive_streaks()', 'execute')
          and not has_function_privilege('anon', 'public.refresh_consecutive_streaks()', 'execute'), 'refresh: EXECUTE stays service_role only');
-- a reconcile that fails: the refresh (and its bump) stays committed, the generation is NOT marked processed, the failure is the job's
select pg_temp.days(20, 1, 12, 6);
delete from public.app_settings where key = 'matview_refresh.v_dtr_consecutive_streaks';
select public.refresh_consecutive_streaks();
insert into kv select 'rec0', reconciled_generation::text from public.seven_day_control;
insert into kv select 'gen1', refresh_generation::text from public.seven_day_control;
select ok((select v::bigint from kv where k = 'gen1') > (select v::bigint from kv where k = 'rec0'), 'tick: the refresh left the reconcile behind');
create function public.zz_seven_day_poison() returns trigger language plpgsql as $$ begin raise exception 'poison' using errcode = 'XX001'; end $$;
create trigger zz_seven_day_poison before insert on public.seven_day_events for each row execute function public.zz_seven_day_poison();
select is(pg_temp.st_sql('select public.seven_day_reconcile_tick()'), 'XX001', 'tick: a failing reconcile is a failing job run (visible in Cron Health)');
select is((select reconciled_generation from public.seven_day_control), (select v::bigint from kv where k = 'rec0'), 'tick: an erroring run is not marked as done');
select is((select refresh_generation from public.seven_day_control), (select v::bigint from kv where k = 'gen1'), 'tick: the refresh''s generation bump survives the erroring reconcile (FAILS IF reconcile can undo the refresh)');
select is((select count(*) from public.v_dtr_consecutive_streaks where guard_id = pg_temp.g(20) and duty_streak_days >= 7), 1::bigint, 'tick: the refreshed matview data survives the erroring reconcile');
select is((select count(*) from public.seven_day_duties where guard_id = pg_temp.g(20)), 0::bigint, 'tick: the erroring reconcile wrote nothing');
drop trigger zz_seven_day_poison on public.seven_day_events;
select public.seven_day_reconcile_tick();
select is((select reconciled_generation from public.seven_day_control), (select v::bigint from kv where k = 'gen1'), 'tick: after the failure clears, the generation is processed');
select is((select count(*) from public.seven_day_duties where guard_id = pg_temp.g(20)), 1::bigint, 'tick: and the day is created');
insert into kv select 's_tick', pg_temp.state();
select public.seven_day_reconcile_tick();
select is(pg_temp.state(), (select v from kv where k = 's_tick'), 'tick: a second tick with nothing new does nothing');

-- ===== MASS VOID =====================================================================================================================
select pg_temp.days(n, 1, 9, 3) from generate_series(30, 56) n;
select pg_temp.run();
select is((select created from last_run), 27, 'mass void: setup, 27 new days');
select pg_temp.undo(n, 9) from generate_series(30, 56) n;
select pg_temp.run();
select is((select voided from last_run), 0, 'mass void: the clock starts, nothing is voided');
update public.seven_day_duties set missing_since = now() - interval '2 hours' where missing_since is not null;
select pg_temp.run();
select is((select voided from last_run), 0, 'mass void: a run that would void 27 days voids NONE (FAILS IF a DTR outage voids the queue)');
select is((select mass_void_blocked from last_run), 1, 'mass void: the run reports that the brake held');
select is((select count(*) from public.seven_day_duties where guard_id between pg_temp.g(30) and pg_temp.g(56) and status = 'void'), 0::bigint, 'mass void: all 27 days are still live');
select ok((select errors = 1 and first_sqlstate = 'SD001' from public.cron_run_results where job_name = 'seven-day-reconcile'), 'mass void: Cron Health''s run result says SD001 (errors = 1)');
select ok((select count(*) = 1 from public.cron_run_result_history where job_name = 'seven-day-reconcile' and first_sqlstate = 'SD001'), 'mass void: and so does the run history Cron Health reads per run');
select public.seven_day_reconcile_tick();
select ok((select reconciled_generation < refresh_generation from public.seven_day_control), 'mass void: the tick keeps the generation open while the brake holds (FAILS IF the next idle tick clears the SD001 alarm)');
select is(pg_temp.st_sql('select public.seven_day_reconcile(''bogus'', false)'), '22023', 'input: an unknown mode is refused (22023)');
select pg_temp.run('full', true);
select is((select voided from last_run), 27, 'mass void: the admin go (allow_mass_void) voids them');
select is((select count(*) from public.seven_day_duties where guard_id between pg_temp.g(30) and pg_temp.g(56) and status = 'void'), 27::bigint, 'mass void: all 27 are void after the go');

-- ===== ACL ===========================================================================================================================
select ok(has_function_privilege('service_role', 'public.seven_day_reconcile(text, boolean)', 'execute') and has_function_privilege('service_role', 'public.seven_day_reconcile_tick()', 'execute')
          and has_function_privilege('service_role', 'public.seven_day_hourly()', 'execute'), 'acl: service_role can run the three jobs');
select ok(not has_function_privilege('authenticated', 'public.seven_day_reconcile(text, boolean)', 'execute') and not has_function_privilege('anon', 'public.seven_day_reconcile(text, boolean)', 'execute')
          and not has_function_privilege('authenticated', 'public.seven_day_reconcile_tick()', 'execute') and not has_function_privilege('anon', 'public.seven_day_reconcile_tick()', 'execute')
          and not has_function_privilege('authenticated', 'public.seven_day_hourly()', 'execute') and not has_function_privilege('anon', 'public.seven_day_hourly()', 'execute'),
  'acl: no session role can run reconcile, the tick or the hourly job (FAILS IF a user can void days)');
select ok(not exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
                       where p.oid in ('public.seven_day_reconcile(text, boolean)'::regprocedure, 'public.seven_day_reconcile_tick()'::regprocedure, 'public.seven_day_hourly()'::regprocedure,
                                       'public.seven_day_merge_reaches(uuid, uuid)'::regprocedure) and x.grantee = 0), 'acl: PUBLIC holds no EXECUTE on any of them');
select ok(not has_function_privilege('service_role', 'public.seven_day_merge_reaches(uuid, uuid)', 'execute') and not has_function_privilege('authenticated', 'public.seven_day_merge_reaches(uuid, uuid)', 'execute'),
  'acl: the merge helper has no session or service grant');
select ok((select bool_and(p.prosecdef and p.proconfig = array['search_path=""']) from pg_proc p
            where p.oid in ('public.seven_day_reconcile(text, boolean)'::regprocedure, 'public.seven_day_reconcile_tick()'::regprocedure, 'public.seven_day_hourly()'::regprocedure,
                            'public.seven_day_merge_reaches(uuid, uuid)'::regprocedure)), 'acl: all four are SECURITY DEFINER with search_path = ''''');
-- a caller with a JWT (even the table owner here) is refused
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(), 'role', 'authenticated')::text, true);
select is(pg_temp.st_sql('select * from public.seven_day_reconcile(''recent'', false)'), '42501', 'deny: reconcile raises when auth.uid() is not null');
-- the predecessor guard of 20270303100200 accepts the md5 of the body that file writes (a second apply must not be refused); this is the live body after all migrations
select is((select md5(p.prosrc) from pg_proc p where p.oid = 'public.seven_day_reconcile(text,boolean)'::regprocedure), '0788840ea3810ddec04f5a6018a4a8c0',
  'guard: the md5 the 20270303100200 predecessor guard also accepts is the live reconcile body (FAILS IF a second apply of that file would be refused)');
select is(pg_temp.st_sql('select public.seven_day_reconcile_tick()'), '42501', 'deny: the tick raises when auth.uid() is not null');
select is(pg_temp.st_sql('select * from public.seven_day_hourly()'), '42501', 'deny: the hourly job raises when auth.uid() is not null');
select set_config('request.jwt.claims', '', true);

-- ===== the jobs ======================================================================================================================
select is((select count(*) from cron.job where jobname in ('seven-day-reconcile', 'seven-day-reconcile-full', 'seven-day-hourly')), 3::bigint, 'cron: the three jobs are scheduled');
select is((select schedule from cron.job where jobname = 'seven-day-reconcile-full'), '30 18 * * *', 'cron: the nightly full reconcile runs at 02:30 PHT (18:30 UTC)');
select ok((select command like '%refresh_consecutive_streaks()%seven_day_reconcile(''full'')%' from cron.job where jobname = 'seven-day-reconcile-full'), 'cron: the nightly job refreshes, then reconciles in full');

select * from finish();
rollback;
