-- Proof for public.guard_request_stuck_sweep and public.guard_request_stuck_transfers (migration 20261216100000), run as the privileged
-- connection that owns the objects (the sweep is service_role-only; its privileges are asserted in rls_coguard_vote_integrity.test.sql).
--
-- WHAT IS PROVED. An approved, unmaterialized, DUE transfer that the nightly run deferred on `p_min_nights` (7) DISTINCT Asia/Manila nights within
-- ONE approval episode (the request's approved_at, server-owned by the approval stamp trigger) gets ONE stuck row, ONE audit row on the request
-- and counts in the reply; the reply is one row of three counts. A night is the Asia/Manila date of (last_deferred_at + 12 h), so a duplicate run,
-- a late 00:07 run or an early 23:58 run of the same scheduled midnight count once. An undo-approval + re-approval starts a NEW episode (the old row
-- is deleted, the old deferral row is ignored); a stuck transfer revised to a future start is no longer stuck; a legacy approved transfer with a
-- NULL approved_at is COUNTED (unkeyed_total), never tracked.
-- The cron function is NOT touched: the deferral rows are written here directly, with last_deferred_at set per call (the real cron overwrites it
-- once per night). now() is the transaction start in this file, so "earlier" approvals are produced by AGEING approved_at with a privileged
-- UPDATE of that column alone (the approval stamp trigger fires on status only). Everything rolls back; synthetic fixtures only.
begin;
create extension if not exists pgtap with schema extensions;
select plan(52);

insert into auth.users (id, email, aud, role) values
  ('cacacaca-0000-4000-8000-0000000000a1', 'pgtap-sw-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('cacacaca-0000-4000-8000-0000000000b1', 'pgtap-sw-filer@pgtap.invalid', 'authenticated', 'authenticated');
-- adm is a Deployment EDITOR (#2647 PR B): it approves through the RPC and PATCHes requests below, which need Deployment edit
update public.profiles set roles = array['admin', 'super_admin'], status = 'active' where id = 'cacacaca-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['supervisor'], status = 'active' where id = 'cacacaca-0000-4000-8000-0000000000b1';
insert into public.clients (id, name) values ('cacacaca-0000-4000-8000-0000000000d1', 'pgTAP SW Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('cacacaca-0000-4000-8000-000000000001', 'pgTAP SW Store',  'NCR', 'Pgtap City', 'cacacaca-0000-4000-8000-0000000000d1', '2025-01-01'),
  ('cacacaca-0000-4000-8000-000000000002', 'pgTAP SW Target', 'NCR', 'Pgtap City', 'cacacaca-0000-4000-8000-0000000000d1', '2025-01-01');
insert into public.employees (id, employee_type, status, detachment_id) values
  ('cacacaca-0000-4000-8000-0000000000e1', 'guard', 'on_duty', 'cacacaca-0000-4000-8000-000000000001'),
  ('cacacaca-0000-4000-8000-0000000000e2', 'guard', 'on_duty', 'cacacaca-0000-4000-8000-000000000001');

create function pg_temp.u(p text) returns uuid language sql immutable as $f$
  select case p when 'adm' then 'cacacaca-0000-4000-8000-0000000000a1' when 'fil' then 'cacacaca-0000-4000-8000-0000000000b1' end::uuid $f$;
create function pg_temp.e(n int) returns uuid language sql immutable as $f$ select ('cacacaca-0000-4000-8000-0000000000e' || n::text)::uuid $f$;
create function pg_temp.q(n int) returns uuid language sql immutable as $f$ select ('facafaca-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.today() returns date language sql as $f$ select (now() at time zone 'Asia/Manila')::date $f$;
-- a point in time as the Asia/Manila wall clock: pht(day, hour, minute)
create function pg_temp.pht(d date, hh int default 0, mm int default 0) returns timestamptz language sql as $f$ select (d + make_time(hh, mm, 0)) at time zone 'Asia/Manila' $f$;
-- an approved (or p_status) transfer of subject e1 / the type p_type, due since 12 days; approved_at is stamped by the trigger, then AGED by 30 days
create function pg_temp.mkt(n int, p_status text default 'approved', p_type text default 'transfer', p_subject int default 1) returns void language plpgsql as $f$
begin
  insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, admin_assigned_detachment_id, start_date, end_date, date_submitted, approved_by)
  values (pg_temp.q(n), p_type, p_status, pg_temp.e(p_subject), pg_temp.u('fil'), 'cacacaca-0000-4000-8000-000000000001', 'cacacaca-0000-4000-8000-000000000002',
          pg_temp.today() - 12, case when p_type = 'transfer' then null else pg_temp.today() - 11 end, pg_temp.today() - 20, case when p_status = 'approved' then pg_temp.u('adm') end);
  update public.guard_requests set approved_at = approved_at - interval '30 days' where id = pg_temp.q(n) and approved_at is not null;
end $f$;
create function pg_temp.age(n int, p_days int) returns void language sql as $f$ update public.guard_requests set approved_at = approved_at - make_interval(days => p_days) where id = pg_temp.q(n) $f$;
-- the nightly run's deferral of request n, last_deferred_at = p_ts (an upsert, as the cron does)
create function pg_temp.defer(n int, p_ts timestamptz) returns void language sql as $f$
  insert into public.guard_request_materialize_deferrals (request_id, last_sqlstate, first_deferred_at, last_deferred_at)
  values (pg_temp.q(n), 'EWT04', p_ts, p_ts)
  on conflict (request_id) do update set last_deferred_at = excluded.last_deferred_at, defer_count = public.guard_request_materialize_deferrals.defer_count + 1 $f$;
-- the sweep's reply as 'stuck|pending|unkeyed' (and that it is exactly ONE row)
create function pg_temp.sw(p_min int default 7) returns text language plpgsql as $f$
declare r record; c int := 0; o text;
begin
  for r in select * from public.guard_request_stuck_sweep(p_min) loop c := c + 1; o := r.stuck_total || '|' || r.pending_total || '|' || r.unkeyed_total; end loop;
  if c <> 1 then raise exception 'the sweep returned % rows', c; end if;
  return o;
end $f$;
-- cnt consecutive nights starting at day p_first (00:00 PHT each), the sweep run after each; returns the last reply
create function pg_temp.nights(n int, p_first date, p_cnt int, p_min int default 7) returns text language plpgsql as $f$
declare i int; o text;
begin
  for i in 0 .. p_cnt - 1 loop
    perform pg_temp.defer(n, pg_temp.pht(p_first + i));
    o := pg_temp.sw(p_min);
  end loop;
  return o;
end $f$;
-- 'night_count|first offset|last offset|stuck' of request n's stuck row ('-' when there is none)
create function pg_temp.sr(n int) returns text language sql volatile as $f$
  select coalesce((select s.night_count || '|' || (s.first_night - pg_temp.today())::text || '|' || (s.last_night - pg_temp.today())::text || '|' || (s.stuck_at is not null)::text
                     from public.guard_request_stuck_transfers s where s.request_id = pg_temp.q(n)), '-') $f$;
create function pg_temp.aud_n(n int) returns int language sql volatile as $f$
  select count(*)::int from public.guard_request_audit a where a.request_id = pg_temp.q(n) and a.reason like 'materialization stuck:%' $f$;
create function pg_temp.clear(n int) returns void language sql as $f$ delete from public.guard_requests where id = pg_temp.q(n) $f$;
-- run p_sql as the admin-tier user (authenticated) and return the rows touched / the RPC reply
create function pg_temp.run_adm(p_sql text) returns bigint language plpgsql as $f$
declare c bigint;
begin
  perform set_config('request.jwt.claims', '{"sub":"' || pg_temp.u('adm') || '","role":"authenticated"}', true);
  set local role authenticated;
  execute p_sql;
  get diagnostics c = row_count;
  reset role;
  return c;
end $f$;
create function pg_temp.rpc_adm(p_n int, p_from text, p_upd jsonb) returns jsonb language plpgsql as $f$
declare r jsonb; v_exp jsonb;
begin
  select jsonb_build_object('start_date', g.start_date, 'end_date', g.end_date, 'reason', g.reason) into v_exp from public.guard_requests g where g.id = pg_temp.q(p_n);
  perform set_config('request.jwt.claims', '{"sub":"' || pg_temp.u('adm') || '","role":"authenticated"}', true);
  set local role authenticated;
  select public.guard_request_transition(pg_temp.q(p_n), p_from, p_upd, '{"actor_role":"admin"}'::jsonb, v_exp, null) into r;
  reset role;
  return r;
end $f$;

-- ===== shape =======================================================================================================================
select has_table('public', 'guard_request_stuck_transfers', 'the stuck-transfer table exists');
select is((select count(*)::int from information_schema.columns where table_schema = 'public' and table_name = 'guard_request_stuck_transfers'
            and column_name = any (array['request_id', 'approved_at', 'night_count', 'first_night', 'last_night', 'stuck_at', 'supervisor_notified_at', 'admin_notified_at'])), 8, 'it has the eight columns the route relies on');
select is((select c.relrowsecurity and not c.relforcerowsecurity and not exists (select 1 from pg_policy where polrelid = c.oid) from pg_class c where c.oid = 'public.guard_request_stuck_transfers'::regclass), true, 'RLS is on and there is no policy (nobody reads it through a session)');
select is((select p.proowner from pg_proc p where p.oid = to_regprocedure('public.guard_request_stuck_sweep(integer)')),
          (select c.relowner from pg_class c where c.oid = 'public.guard_request_materialize_deferrals'::regclass), 'the sweep is owned by the owner of the deferral table (it reads a table closed to every role)');
select is((select p.proowner from pg_proc p where p.oid = to_regprocedure('public.guard_request_stuck_sweep(integer)')),
          (select c.relowner from pg_class c where c.oid = 'public.guard_request_stuck_transfers'::regclass), '... and of the stuck table');
select is((select p.prosecdef and p.proconfig @> array['search_path=""', 'lock_timeout=5s'] from pg_proc p where p.oid = to_regprocedure('public.guard_request_stuck_sweep(integer)')), true, 'the sweep is SECURITY DEFINER with search_path "" and lock_timeout 5s');

-- ===== 7 distinct nights => stuck, ONE audit row ===================================================================================
select pg_temp.mkt(1);
select is(pg_temp.nights(1, pg_temp.today() - 20, 6), '0|0|0', 'SIX nights: nothing is stuck yet (the reply is one row of three counts)');
select is(pg_temp.sr(1) || '|' || pg_temp.aud_n(1), '6|-20|-15|false|0', 'six nights counted, first / last night recorded, no stuck_at, no audit row');
select is(pg_temp.nights(1, pg_temp.today() - 14, 1), '1|1|0', 'the SEVENTH night: stuck_total 1, pending_total 1 (no stamp yet), unkeyed 0');
select is(pg_temp.sr(1) || '|' || pg_temp.aud_n(1), '7|-20|-14|true|1', 'stuck_at is set and ONE audit row was written');
select is((select a.actor_role || '|' || (a.actor_id is null)::text || '|' || a.from_status || '>' || a.to_status from public.guard_request_audit a where a.request_id = pg_temp.q(1) and a.reason like 'materialization stuck:%'), 'cron|true|approved>approved', 'the audit row is the cron label, no actor, approved > approved');
select is(pg_temp.nights(1, pg_temp.today() - 13, 1), '1|1|0', 'an EIGHTH night: still one stuck transfer');
select is(pg_temp.sr(1) || '|' || pg_temp.aud_n(1), '8|-20|-13|true|1', 'night_count 8, still ONE audit row (no second row per episode)');
select is(pg_temp.sw(), '1|1|0', 'a sweep with no new night changes nothing');
select is(pg_temp.sr(1), '8|-20|-13|true', 'night_count is unchanged by a repeat sweep');
update public.guard_request_stuck_transfers set supervisor_notified_at = now() where request_id = pg_temp.q(1);
select is(pg_temp.sw(), '1|1|0', 'pending_total counts a stuck row with ONE stamp missing');
update public.guard_request_stuck_transfers set admin_notified_at = now() where request_id = pg_temp.q(1);
select is(pg_temp.sw(), '1|0|0', 'pending_total drops to 0 once both channels are stamped');
select pg_temp.clear(1);

-- ===== duplicate runs and jitter (Codex 4): distinct NIGHTS, not attempts ==========================================================
select pg_temp.mkt(2);
select pg_temp.defer(2, pg_temp.pht(pg_temp.today() - 10, 0, 0)); select pg_temp.sw();
select pg_temp.defer(2, pg_temp.pht(pg_temp.today() - 10, 0, 20)); select pg_temp.sw();
select pg_temp.defer(2, pg_temp.pht(pg_temp.today() - 10, 3, 0)); select pg_temp.sw();
select is(pg_temp.sr(2), '1|-10|-10|false', 'DUPLICATE runs (00:00, 00:20 and 03:00 PHT the same night, three sweeps): night_count 1');
select pg_temp.clear(2);
select pg_temp.mkt(3);
select pg_temp.defer(3, pg_temp.pht(pg_temp.today() - 10, 23, 58) - interval '1 day'); select pg_temp.sw();
select pg_temp.defer(3, pg_temp.pht(pg_temp.today() - 10, 0, 7)); select pg_temp.sw();
select is(pg_temp.sr(3), '1|-10|-10|false', 'JITTER: an early 23:58 run and a late 00:07 run of the same scheduled midnight count ONCE');
select pg_temp.clear(3);
-- 00:07 on night 1, 00:00 on the 6 following nights: 6 days minus 7 minutes apart, still 7 distinct nights on the 7th run
select pg_temp.mkt(4);
select pg_temp.defer(4, pg_temp.pht(pg_temp.today() - 20, 0, 7)); select pg_temp.sw();
select is(pg_temp.nights(4, pg_temp.today() - 19, 6), '1|1|0', 'JITTER: 00:07 on day 1 then 00:00 on days 2 to 7 reach 7 nights on the 7th run');
select is(pg_temp.sr(4), '7|-20|-14|true', 'the seven nights are seven distinct dates');
select pg_temp.clear(4);

-- ===== an episode ends with the approval (Codex 3 / R2-1, Fable 1): the real sequence, NO cron in between ==========================
-- RPC path
select pg_temp.mkt(5, 'pending');
select is(pg_temp.rpc_adm(5, 'pending', jsonb_build_object('status', 'approved', 'approved_by', pg_temp.u('adm')))->>'status', 'ok', 'episode 1: the admin approves through the RPC (approved_at is stamped by the trigger)');
select pg_temp.age(5, 30);
select is(pg_temp.nights(5, pg_temp.today() - 20, 7), '1|1|0', 'episode 1: seven nights => stuck');
update public.guard_request_stuck_transfers set supervisor_notified_at = now(), admin_notified_at = now() where request_id = pg_temp.q(5);
select is(pg_temp.sw(), '1|0|0', 'episode 1: both channels stamped');
select pg_temp.rpc_adm(5, 'approved', jsonb_build_object('status', 'pending', 'approved_at', null, 'approved_by', null));
select is(pg_temp.rpc_adm(5, 'pending', jsonb_build_object('status', 'approved', 'approved_by', pg_temp.u('adm')))->>'status', 'ok', 'episode 2: undo-approval then re-approve through the RPC (no cron ran in between)');
select is(pg_temp.sw() || '|' || pg_temp.sr(5), '0|0|0|-', 'a sweep with ONLY the old deferral row: the stuck row is ABSENT (new approved_at), nothing stuck, nothing pending');
select pg_temp.age(5, 10);
select is(pg_temp.nights(5, pg_temp.today() - 9, 7), '1|1|0', 'episode 2: seven NEW nights => stuck again');
select is(pg_temp.sr(5) || '|' || pg_temp.aud_n(5), '7|-9|-3|true|2', 'a NEW row (stamps NULL again) and a NEW audit row: two in all');
select is((select (a.occurred_at >= r.approved_at)::text from public.guard_request_audit a join public.guard_requests r on r.id = a.request_id
            where r.id = pg_temp.q(5) and a.reason like 'materialization stuck:%' order by a.occurred_at desc, a.id desc limit 1), 'true', 'the new audit row is not older than the new approval');
select is((select (supervisor_notified_at is null and admin_notified_at is null)::text from public.guard_request_stuck_transfers where request_id = pg_temp.q(5)), 'true', 'the new episode starts with NULL stamps (both notices are owed again)');
select pg_temp.clear(5);
-- admin PATCH path
select pg_temp.mkt(6);
select is(pg_temp.nights(6, pg_temp.today() - 20, 7), '1|1|0', 'PATCH path, episode 1: stuck');
select pg_temp.run_adm(format('update public.guard_requests set status = %L, approved_at = null, approved_by = null where id = %L', 'pending', pg_temp.q(6)));
select pg_temp.run_adm(format('update public.guard_requests set status = %L, approved_by = %L where id = %L', 'approved', pg_temp.u('adm'), pg_temp.q(6)));
select is(pg_temp.sw() || '|' || pg_temp.sr(6), '0|0|0|-', 'PATCH path: undo + re-approve, sweep with only the old deferral row: the stuck row is ABSENT');
select pg_temp.clear(6);

-- ===== a stuck transfer revised to a FUTURE start is not stuck any more (Codex R2-1) ===============================================
select pg_temp.mkt(7);
select is(pg_temp.nights(7, pg_temp.today() - 20, 7), '1|1|0', 'future start: the transfer is stuck');
select is(pg_temp.run_adm(format('update public.guard_requests set start_date = %L where id = %L', pg_temp.today() + 5, pg_temp.q(7))), 1::bigint, 'an admin PATCH moves the start of the APPROVED transfer to the future');
select is(pg_temp.sw() || '|' || pg_temp.sr(7), '0|0|0|-', 'the next sweep deletes the row; no amber (all totals 0)');
select pg_temp.clear(7);

-- ===== a legacy approved transfer with NULL approved_at (Codex R2-2, Fable 2) ======================================================
alter table public.guard_requests disable trigger guard_requests_z_approval_stamp;
insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, date_submitted, approved_at, approved_by)
values (pg_temp.q(8), 'transfer', 'approved', pg_temp.e(1), pg_temp.u('fil'), 'cacacaca-0000-4000-8000-000000000001', pg_temp.today() - 12, pg_temp.today() - 20, null, pg_temp.u('adm'));
alter table public.guard_requests enable trigger guard_requests_z_approval_stamp;
select is((select approved_at is null from public.guard_requests where id = pg_temp.q(8)), true, 'fixture: an approved transfer with a NULL approved_at (the legacy state; only reachable with the stamp trigger off)');
select pg_temp.defer(8, pg_temp.pht(pg_temp.today() - 3));
select is(pg_temp.sw() || '|' || pg_temp.sr(8) || '|' || pg_temp.aud_n(8), '0|0|1|-|0', 'NULL key: no stuck row, unkeyed_total 1, no audit row');
select is(pg_temp.nights(8, pg_temp.today() - 20, 8), '0|0|1', 'NULL key: eight nights later it is STILL only counted, never tracked');
select pg_temp.clear(8);

-- ===== not stuck / rows of requests that left the stuck state are deleted ==========================================================
-- a vacation leave with seven deferred nights: the alert is for transfers only
select pg_temp.mkt(9, 'approved', 'vacation_leave');
select is(pg_temp.nights(9, pg_temp.today() - 20, 7) || '|' || pg_temp.sr(9), '0|0|0|-', 'NOT STUCK: seven deferred nights of a vacation-leave request (transfers only)');
select pg_temp.clear(9);
-- a cancelled request: its stuck row is deleted by the next sweep
select pg_temp.mkt(10);
select is(pg_temp.nights(10, pg_temp.today() - 20, 7), '1|1|0', 'a transfer is stuck ...');
update public.guard_requests set status = 'cancelled', cancelled_at = now(), cancelled_by = pg_temp.u('adm'), cancelled_actor_role = 'admin' where id = pg_temp.q(10);
select is(pg_temp.sw() || '|' || pg_temp.sr(10), '0|0|0|-', '... and when it is cancelled the next sweep deletes the row (a cancelled request is not counted)');
select pg_temp.clear(10);
-- a materialized transfer
select pg_temp.mkt(11, 'approved', 'transfer', 2);
select pg_temp.nights(11, pg_temp.today() - 20, 7);
select is(pg_temp.sr(11), '7|-20|-14|true', 'a transfer of guard 2 is stuck');
select set_config('request.jwt.claims', '', true);   -- the nightly run is the system (no session): the claims of the admin helpers above must not leak into it (#2647)
select isnt(public.materialize_one_request(pg_temp.q(11)), null::uuid, 'the nightly run finally materializes it (the movement is filed)');
select is(pg_temp.sw() || '|' || pg_temp.sr(11), '0|0|0|-', 'NOT STUCK: a materialized transfer: the next sweep deletes the row');
select pg_temp.clear(11);
-- p_min_nights is honoured
select pg_temp.mkt(12);
select is(pg_temp.nights(12, pg_temp.today() - 20, 3, 3), '1|1|0', 'p_min_nights = 3: stuck on the third night');
select pg_temp.clear(12);

-- ===== 1,050 qualifying transfers (Codex 5): one sweep reply, nothing capped =======================================================
insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, date_submitted, approved_by)
select ('facafaca-0000-4000-8000-' || lpad((1000 + g)::text, 12, '0'))::uuid, 'transfer', 'approved', pg_temp.e(1), pg_temp.u('fil'), 'cacacaca-0000-4000-8000-000000000001',
       pg_temp.today() - 12, pg_temp.today() - 20, pg_temp.u('adm')
  from generate_series(1, 1050) g;
update public.guard_requests set approved_at = approved_at - interval '30 days' where id::text like 'facafaca-0000-4000-8000-%' and (start_date = pg_temp.today() - 12) and request_type = 'transfer';
create function pg_temp.bulk_night(p_day date) returns void language plpgsql as $f$
begin
  insert into public.guard_request_materialize_deferrals (request_id, last_sqlstate, first_deferred_at, last_deferred_at)
  select r.id, 'EWT04', pg_temp.pht(p_day), pg_temp.pht(p_day)
    from public.guard_requests r where r.id >= 'facafaca-0000-4000-8000-000000001001' and r.id <= 'facafaca-0000-4000-8000-000000002050'
  on conflict (request_id) do update set last_deferred_at = excluded.last_deferred_at;
  perform pg_temp.sw();
end $f$;
select pg_temp.bulk_night(pg_temp.today() - 20 + i) from generate_series(0, 6) i;
select is(pg_temp.sw(), '1050|1050|0', '1,050 stuck transfers: ONE reply row with stuck_total 1050 and pending_total 1050');
select is((select count(*)::int from public.guard_request_stuck_transfers where stuck_at is not null and supervisor_notified_at is null and admin_notified_at is null
            and request_id >= 'facafaca-0000-4000-8000-000000001001'), 1050, 'counted in SQL: 1,050 stuck rows, every stamp NULL');
select is((select count(*)::int from public.guard_request_audit a where a.reason like 'materialization stuck:%' and a.request_id >= 'facafaca-0000-4000-8000-000000001001'), 1050, 'and 1,050 audit rows (one per episode)');

-- ===== arguments ===================================================================================================================
select throws_ok($s$ select * from public.guard_request_stuck_sweep(0) $s$, '22023', null, 'DENY: p_min_nights 0');
select throws_ok($s$ select * from public.guard_request_stuck_sweep(61) $s$, '22023', null, 'DENY: p_min_nights 61');
select throws_ok($s$ select * from public.guard_request_stuck_sweep(null) $s$, '22023', null, 'DENY: p_min_nights NULL');
select lives_ok($s$ select * from public.guard_request_stuck_sweep(60) $s$, 'ALLOW twin: p_min_nights 60 (the upper bound)');

select * from finish();
rollback;
