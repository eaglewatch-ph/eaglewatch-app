-- Proof for public.guard_request_transition (#2218; migration 20261213100000) and the policies it runs under (20261213100001), executed as the REAL
-- session roles (`set local role` + request.jwt.claims). Run by `supabase test db` (scripts/verify.mjs `db` step).
--
-- The RPC is ONE transaction: lock the request FOR NO KEY UPDATE, refuse a changed state / snapshot / moved guard, allowlisted UPDATE (*_at = now(),
-- *_by = the caller), the vote re-seed decided from the LOCKED row, the audit row. SECURITY INVOKER: the filer write guard and the audit policy judge it.
-- TWIN RULE (as rls_guard_request_audit_insert.test.sql): every refusal is asserted next to an ALLOW twin that differs in exactly one fact, and
-- every refusal also asserts that NOTHING was written (status, dates, votes and audit count unchanged).
-- Dispositions covered: Codex P1-2 (stale revise, serialized), P2-3 ('' vs NULL reason), R2-2 (admin un-flag needs no snapshot), R2-3 / F2 (a moved
-- guard: any non-admin cancel, every edge leaving approved), F5 (*_by / *_at forced), F6 (restore RPC with an admin who is
-- also the filer; the old two-call sequence still passes after the migrations).
-- 20261216100000 (#2272): the RPC no longer touches the votes. The co-guards are derived in SQL and (re-)seeded by a trigger on guard_requests (an open
-- swap request carries {901, 902, 903}: the request store's employees minus the subject, who lives in a third store here); p_coguards is accepted and
-- IGNORED (no list / an empty list / a foreign list / a list on a non-revise edge all succeed; F4's id filtering is the derivation itself).
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(94);

insert into auth.users (id, email, aud, role) values
  ('c6c6c6c6-0000-4000-8000-0000000000a1', 'pgtap-tr-admin@pgtap.invalid',  'authenticated', 'authenticated'),
  ('c6c6c6c6-0000-4000-8000-0000000000a3', 'pgtap-tr-adminfiler@pgtap.invalid', 'authenticated', 'authenticated'),
  ('c6c6c6c6-0000-4000-8000-0000000000b1', 'pgtap-tr-filer@pgtap.invalid',  'authenticated', 'authenticated'),
  ('c6c6c6c6-0000-4000-8000-0000000000b2', 'pgtap-tr-other@pgtap.invalid',  'authenticated', 'authenticated'),
  ('c6c6c6c6-0000-4000-8000-0000000000a2', 'pgtap-tr-rst@pgtap.invalid',     'authenticated', 'authenticated'),
  ('c6c6c6c6-0000-4000-8000-0000000000a4', 'pgtap-tr-ina@pgtap.invalid',     'authenticated', 'authenticated');
-- adm is a Deployment EDITOR (#2647 PR B: approving, flagging and un-flagging another user's request now need Deployment edit, so every review case below keeps its meaning as the
-- editor's). adf (the admin filer) stays an unclassified admin: the restricted original-filer case. rst = a restricted admin (no classification), ina = an inactive editor.
update public.profiles set roles = array['admin', 'super_admin'], status = 'active' where id = 'c6c6c6c6-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['admin'], status = 'active' where id in ('c6c6c6c6-0000-4000-8000-0000000000a2', 'c6c6c6c6-0000-4000-8000-0000000000a3');
update public.profiles set roles = array['admin', 'super_admin'], status = 'inactive' where id = 'c6c6c6c6-0000-4000-8000-0000000000a4';
update public.profiles set roles = array['supervisor'], status = 'active' where id in ('c6c6c6c6-0000-4000-8000-0000000000b1', 'c6c6c6c6-0000-4000-8000-0000000000b2');

insert into public.clients (id, name) values ('c6c6c6c6-0000-4000-8000-0000000000d1', 'pgTAP TR Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('c6c6c6c6-0000-4000-8000-000000000001', 'pgTAP TR Store',  'NCR', 'Pgtap City', 'c6c6c6c6-0000-4000-8000-0000000000d1', '2025-01-01'),
  ('c6c6c6c6-0000-4000-8000-000000000002', 'pgTAP TR Target', 'NCR', 'Pgtap City', 'c6c6c6c6-0000-4000-8000-0000000000d1', '2025-01-01'),
  ('c6c6c6c6-0000-4000-8000-000000000003', 'pgTAP TR Subjects', 'NCR', 'Pgtap City', 'c6c6c6c6-0000-4000-8000-0000000000d1', '2025-01-01');
-- co-guards 901 / 902 / 903 at the request store, 904 at the OTHER store; a request's subject guard is g(n), who lives in a THIRD store so that the
-- derived co-guard set of every swap request (20261216100000: the request store's employees minus the subject) is exactly {901, 902, 903}. A swap / consecutive-DO
-- request's subject must be IN the request's store (20261216100000, R1-F1), so such a subject lives in the request store with the DISMISSED status (an excluded
-- status: never a co-guard of the other swap requests); every other type keeps the subject in the third store.
insert into public.employees (id, employee_type, status, detachment_id) values
  ('c6c6c6c6-0000-4000-8000-000000000901', 'guard', 'on_duty', 'c6c6c6c6-0000-4000-8000-000000000001'),
  ('c6c6c6c6-0000-4000-8000-000000000902', 'guard', 'on_duty', 'c6c6c6c6-0000-4000-8000-000000000001'),
  ('c6c6c6c6-0000-4000-8000-000000000903', 'guard', 'on_duty', 'c6c6c6c6-0000-4000-8000-000000000001'),
  ('c6c6c6c6-0000-4000-8000-000000000904', 'guard', 'on_duty', 'c6c6c6c6-0000-4000-8000-000000000002');

create function pg_temp.u(p text) returns uuid language sql immutable as $f$
  select case p when 'adm' then 'c6c6c6c6-0000-4000-8000-0000000000a1' when 'adf' then 'c6c6c6c6-0000-4000-8000-0000000000a3'
                when 'fil' then 'c6c6c6c6-0000-4000-8000-0000000000b1' when 'oth' then 'c6c6c6c6-0000-4000-8000-0000000000b2'
                when 'rst' then 'c6c6c6c6-0000-4000-8000-0000000000a2' when 'ina' then 'c6c6c6c6-0000-4000-8000-0000000000a4' end::uuid $f$;
create function pg_temp.g(n int) returns uuid language sql immutable as $f$ select ('c6c6c6c6-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.q(n int) returns uuid language sql immutable as $f$ select ('f6f6f6f6-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.today() returns date language sql as $f$ select (now() at time zone 'Asia/Manila')::date $f$;
create function pg_temp.as_user(p_sub uuid) returns void language sql as $f$ select set_config('request.jwt.claims', '{"sub":"' || p_sub || '","role":"authenticated"}', true) $f$;
-- request n (own guard g(n)) of p_type in p_status filed by p_filer; p_days = start offset (past offsets keep the cron away); an OPEN swap request gets its
-- three no_response votes (901 / 902 / 903) from the seed trigger
create function pg_temp.mk(n int, p_type text, p_status text, p_filer text, p_days int default 20, p_reason text default null) returns void language plpgsql as $f$
begin
  insert into public.employees (id, employee_type, status, detachment_id)
  values (pg_temp.g(n), 'guard', case when p_type in ('swap_day_off', 'consecutive_day_off') then 'dismissed' else 'on_duty' end,
          case when p_type in ('swap_day_off', 'consecutive_day_off') then 'c6c6c6c6-0000-4000-8000-000000000001' else 'c6c6c6c6-0000-4000-8000-000000000003' end::uuid);
  insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted, reason,
                                     approved_by, approved_at, flagged_by, flagged_at)
  values (pg_temp.q(n), p_type, p_status, pg_temp.g(n), pg_temp.u(p_filer), 'c6c6c6c6-0000-4000-8000-000000000001',
          pg_temp.today() + p_days, case p_type when 'transfer' then null when 'swap_day_off' then pg_temp.today() + p_days else pg_temp.today() + p_days + 1 end,
          pg_temp.today() - 12, p_reason,
          case when p_status = 'approved' then pg_temp.u('adm') end, case when p_status = 'approved' then now() end,
          case when p_status = 'flagged' then pg_temp.u('adm') end, case when p_status = 'flagged' then now() end);
end $f$;
-- the request's raw start / end / reason, as the expected snapshot the caller read (p_mod overrides a key)
create function pg_temp.snap(n int, p_mod jsonb default '{}'::jsonb) returns jsonb language sql as $f$
  select jsonb_build_object('start_date', r.start_date, 'end_date', r.end_date, 'reason', r.reason) || p_mod from public.guard_requests r where r.id = pg_temp.q(n) $f$;
-- the call: a statement text (throws_ok runs it) and a runner that returns the reply
create function pg_temp.tr(n int, p_from text, p_upd jsonb, p_audit jsonb, p_exp jsonb default '{}'::jsonb, p_co uuid[] default null) returns text language sql as $f$
  select format('select public.guard_request_transition(%L, %L, %L::jsonb, %L::jsonb, %L::jsonb, %L::uuid[])', pg_temp.q(n), p_from, p_upd, p_audit, p_exp, p_co) $f$;
create function pg_temp.go(p_sql text) returns jsonb language plpgsql as $f$ declare r jsonb; begin execute p_sql into r; return r; end $f$;
create function pg_temp.aud(p_role text, p_reason text default null) returns jsonb language sql as $f$ select jsonb_build_object('actor_role', p_role, 'reason', p_reason) $f$;
create function pg_temp.ok() returns jsonb language sql as $f$ select '{"status":"ok"}'::jsonb $f$;
create function pg_temp.conflict(p text) returns jsonb language sql as $f$ select jsonb_build_object('status', 'conflict', 'reason', p) $f$;
-- 'status|start offset|reason|audit rows|votes'
create function pg_temp.st(n int) returns text language sql as $f$
  select r.status || '|' || (r.start_date - pg_temp.today())::text || '|' || coalesce(r.reason, '-')
         || '|' || (select count(*) from public.guard_request_audit a where a.request_id = r.id)::text
         || '|' || (select count(*) from public.guard_request_coguard_votes v where v.request_id = r.id)::text
    from public.guard_requests r where r.id = pg_temp.q(n) $f$;
create function pg_temp.vote_ids(n int) returns text language sql as $f$
  select coalesce(string_agg(right(v.coguard_id::text, 3) || ':' || v.vote, ',' order by v.coguard_id), '-') from public.guard_request_coguard_votes v where v.request_id = pg_temp.q(n) $f$;
-- a service key that names a user (R4-1: it is that user)
create function pg_temp.as_named(p_sub uuid) returns void language sql as $f$ select set_config('request.jwt.claims', '{"sub":"' || p_sub || '","role":"service_role"}', true) $f$;
create function pg_temp.audit_last(n int) returns text language sql as $f$
  select coalesce(a.from_status, '-') || '>' || a.to_status || '|' || a.actor_role || '|' || (a.actor_id = pg_temp.u('adm'))::text
    from public.guard_request_audit a where a.request_id = pg_temp.q(n) order by a.occurred_at desc, a.id desc limit 1 $f$;

-- fixtures (privileged connection). 1 approve ok · 2..4 stale start / end / reason · 5 '' vs NULL · 6 missing key · 7 wrong from · 8 filer approve ·
-- 9 transfer · 10..14 allowlists · 15 spare · 16..19 revise (votes replaced / kept / stale / in place) · 20 un-flag · 21..23 co-guard rules · 24 spare ·
-- 25..29, 34 moved guard · 30 plain cancel · 31 two-call · 32 admin-filer restore · 33 interleave
select pg_temp.mk(1, 'vacation_leave', 'pending', 'fil', 20, 'reason one');
select pg_temp.mk(2, 'vacation_leave', 'pending', 'fil'); select pg_temp.mk(3, 'vacation_leave', 'pending', 'fil'); select pg_temp.mk(4, 'vacation_leave', 'pending', 'fil', 20, 'reason four');
select pg_temp.mk(5, 'vacation_leave', 'pending', 'fil'); select pg_temp.mk(6, 'vacation_leave', 'pending', 'fil'); select pg_temp.mk(7, 'vacation_leave', 'pending', 'fil');
select pg_temp.mk(8, 'vacation_leave', 'pending', 'fil'); select pg_temp.mk(9, 'transfer', 'pending', 'fil');
select pg_temp.mk(10, 'vacation_leave', 'pending', 'fil'); select pg_temp.mk(11, 'vacation_leave', 'cancelled', 'fil'); select pg_temp.mk(12, 'vacation_leave', 'approved', 'fil');
select pg_temp.mk(13, 'vacation_leave', 'pending', 'fil'); select pg_temp.mk(14, 'vacation_leave', 'pending', 'fil'); select pg_temp.mk(15, 'vacation_leave', 'pending', 'fil');
select pg_temp.mk(16, 'swap_day_off', 'flagged', 'fil'); select pg_temp.mk(17, 'swap_day_off', 'flagged', 'fil'); select pg_temp.mk(18, 'swap_day_off', 'flagged', 'fil');
select pg_temp.mk(19, 'swap_day_off', 'pending', 'fil'); select pg_temp.mk(20, 'swap_day_off', 'flagged', 'fil');
select pg_temp.mk(21, 'swap_day_off', 'pending', 'fil'); select pg_temp.mk(22, 'swap_day_off', 'pending', 'fil'); select pg_temp.mk(23, 'swap_day_off', 'pending', 'fil');
select pg_temp.mk(24, 'vacation_leave', 'pending', 'fil');
select pg_temp.mk(25, 'vacation_leave', 'approved', 'fil', -10); select pg_temp.mk(26, 'vacation_leave', 'approved', 'fil', -10); select pg_temp.mk(27, 'vacation_leave', 'approved', 'fil', -10);
select pg_temp.mk(28, 'vacation_leave', 'approved', 'fil', -10); select pg_temp.mk(29, 'vacation_leave', 'approved', 'fil', -10);
select pg_temp.mk(30, 'vacation_leave', 'pending', 'fil'); select pg_temp.mk(31, 'vacation_leave', 'pending', 'fil'); select pg_temp.mk(32, 'vacation_leave', 'approved', 'adf', -10);
select pg_temp.mk(33, 'vacation_leave', 'pending', 'fil'); select pg_temp.mk(34, 'vacation_leave', 'approved', 'fil', -10);
select pg_temp.mk(35, 'swap_day_off', 'pending', 'fil');   -- 35: the empty-list revise
-- #2647 PR B (Deployment edit): 40 rst approves · 41 rst flags · 42 rst un-flags another's · 43 rst cancels · 44 rst undoes an approval · 45 rst resubmits their own flagged request ·
-- 46 the filer approves · 47 named rst approves · 48 named adm approves · 49 named ina approves
select pg_temp.mk(40, 'vacation_leave', 'pending', 'fil'); select pg_temp.mk(41, 'vacation_leave', 'pending', 'fil'); select pg_temp.mk(42, 'vacation_leave', 'flagged', 'fil');
select pg_temp.mk(43, 'vacation_leave', 'pending', 'fil'); select pg_temp.mk(44, 'vacation_leave', 'approved', 'fil'); select pg_temp.mk(45, 'vacation_leave', 'flagged', 'rst');
select pg_temp.mk(46, 'vacation_leave', 'pending', 'fil'); select pg_temp.mk(47, 'vacation_leave', 'pending', 'fil'); select pg_temp.mk(48, 'vacation_leave', 'pending', 'fil');
select pg_temp.mk(70, 'vacation_leave', 'pending', 'fil'); select pg_temp.mk(71, 'vacation_leave', 'pending', 'fil'); select pg_temp.mk(72, 'vacation_leave', 'pending', 'rst'); select pg_temp.mk(73, 'vacation_leave', 'pending', 'rst');
select pg_temp.mk(49, 'vacation_leave', 'pending', 'fil');
-- 74: filed BY the Deployment editor (adm), then materialized: the editor's own cancel of it goes through the restore RPC
select pg_temp.mk(74, 'vacation_leave', 'approved', 'adm', -10);
-- 25..29, 32 and 34 materialize through the DEFINER function: they carry a movement link
select public.materialize_one_request(pg_temp.q(n)) from unnest(array[25, 26, 27, 28, 29, 32, 34]) n;
select public.materialize_one_request(pg_temp.q(74));
-- 29 and 34 are the guard_out leftover: a PENDING request that still carries its movement link (an undo-approval that kept the movement)
update public.guard_requests set status = 'pending', approved_by = null, approved_at = null where id in (pg_temp.q(29), pg_temp.q(34));
select is((select count(*)::int from public.guard_requests where materialized_movement_id is not null and id = any (array[pg_temp.q(25), pg_temp.q(26), pg_temp.q(27), pg_temp.q(28), pg_temp.q(29), pg_temp.q(32), pg_temp.q(34)])),
          7, 'fixture: the seven moved-guard requests carry a movement link');

-- ===== shape =======================================================================================================================
select ok(not (select p.prosecdef from pg_proc p where p.oid = to_regprocedure('public.guard_request_transition(uuid,text,jsonb,jsonb,jsonb,uuid[])')), 'guard_request_transition is SECURITY INVOKER (RLS stays the authority)');
select ok((select p.proconfig @> array['search_path=public, pg_temp', 'lock_timeout=5s'] from pg_proc p where p.oid = to_regprocedure('public.guard_request_transition(uuid,text,jsonb,jsonb,jsonb,uuid[])')), 'it carries search_path and lock_timeout (h33)');
select ok(has_function_privilege('authenticated', 'public.guard_request_transition(uuid,text,jsonb,jsonb,jsonb,uuid[])', 'execute')
          and not has_function_privilege('anon', 'public.guard_request_transition(uuid,text,jsonb,jsonb,jsonb,uuid[])', 'execute'), 'authenticated may call it, anon may not (h28)');
select is((select count(*)::int from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
            where p.oid in (to_regprocedure('public.guard_request_transition(uuid,text,jsonb,jsonb,jsonb,uuid[])'), to_regprocedure('public.guard_request_file(jsonb,uuid[])')) and a.grantee = 0),
          0, 'PUBLIC holds no EXECUTE on either RPC');

-- ===== admin approve: the snapshot ==================================================================================================
set local role authenticated;
select pg_temp.as_user(pg_temp.u('adm'));
-- ALLOW; the caller sends forged approved_by / a stale approved_at: both are replaced (F5)
select is(pg_temp.go(pg_temp.tr(1, 'pending', jsonb_build_object('status', 'approved', 'approved_at', '2020-01-01T00:00:00Z', 'approved_by', pg_temp.u('fil')), pg_temp.aud('admin'), pg_temp.snap(1))),
          pg_temp.ok(), 'ALLOW: admin approves with the snapshot they saw');
select is((select (r.approved_by = pg_temp.u('adm') and r.approved_at = now())::text from public.guard_requests r where r.id = pg_temp.q(1)), 'true', 'F5: approved_by is the caller and approved_at is now(), whatever the caller sent');
select is(pg_temp.st(1) || '|' || pg_temp.audit_last(1), 'approved|20|reason one|1|0|pending>approved|admin|true', 'ALLOW: status approved, one audit row pending>approved written by the admin');
-- one twin per changed key: refused, nothing written
select is(pg_temp.go(pg_temp.tr(2, 'pending', '{"status":"approved"}', pg_temp.aud('admin'), pg_temp.snap(2, jsonb_build_object('start_date', pg_temp.today() + 19)))), pg_temp.conflict('request_changed'), 'DENY: start_date changed since the admin looked (twin: approve 1)');
select is(pg_temp.go(pg_temp.tr(3, 'pending', '{"status":"approved"}', pg_temp.aud('admin'), pg_temp.snap(3, jsonb_build_object('end_date', pg_temp.today() + 25)))), pg_temp.conflict('request_changed'), 'DENY: end_date changed (twin: approve 1)');
select is(pg_temp.go(pg_temp.tr(4, 'pending', '{"status":"approved"}', pg_temp.aud('admin'), pg_temp.snap(4, jsonb_build_object('reason', 'reason FOUR')))), pg_temp.conflict('request_changed'), 'DENY: reason changed (twin: approve 1)');
select is(pg_temp.st(2) || '|' || pg_temp.st(3) || '|' || pg_temp.st(4), 'pending|20|-|0|0|pending|20|-|0|0|pending|20|reason four|0|0', 'DENY x3: status, dates, reason and audit count unchanged');
-- P2-3: '' and NULL are the same "no reason" (request 5 has NULL; the snapshot carries '')
select is(pg_temp.go(pg_temp.tr(5, 'pending', '{"status":"approved"}', pg_temp.aud('admin'), pg_temp.snap(5, '{"reason":""}'))), pg_temp.ok(), 'ALLOW: a snapshot reason of empty string matches a NULL reason (twin of the reason deny)');
-- a snapshot key missing is a client bug: 22023 and nothing written
select throws_ok(pg_temp.tr(6, 'pending', '{"status":"approved"}', pg_temp.aud('admin'), pg_temp.snap(6) - 'reason'), '22023', null, 'DENY: the approve snapshot lacks the reason key (twin: approve 1)');
select throws_ok(pg_temp.tr(6, 'pending', '{"status":"approved"}', pg_temp.aud('admin'), '{}'), '22023', null, 'DENY: no approve snapshot at all (twin: approve 1)');
select is(pg_temp.st(6), 'pending|20|-|0|0', 'DENY: nothing written');
select is(pg_temp.go(pg_temp.tr(7, 'flagged', '{"status":"pending","flagged_at":null,"flagged_by":null}', pg_temp.aud('admin'))), pg_temp.conflict('request_state'), 'DENY: wrong from status (the request is pending, the caller says flagged)');
select is(pg_temp.go(pg_temp.tr(7, 'pending', jsonb_build_object('status', 'flagged', 'flagged_at', '2020-01-01T00:00:00Z', 'flagged_by', pg_temp.u('fil'), 'admin_note', 'look'), pg_temp.aud('admin', 'look'))), pg_temp.ok(), 'ALLOW twin: the right from status (admin flags request 7; a forged flagged_by / stale flagged_at are sent)');
select is(pg_temp.st(7) || '|' || pg_temp.audit_last(7), 'flagged|20|-|1|0|pending>flagged|admin|true', 'ALLOW: flagged, one audit row');
select is((select (r.flagged_by = pg_temp.u('adm') and r.flagged_at = now() and r.admin_note = 'look')::text from public.guard_requests r where r.id = pg_temp.q(7)), 'true', 'F5: flagged_by / flagged_at are forced, admin_note kept');
select is(pg_temp.go(pg_temp.tr(9, 'pending', jsonb_build_object('status', 'approved', 'approved_at', now(), 'approved_by', pg_temp.u('adm'), 'admin_assigned_detachment_id', 'c6c6c6c6-0000-4000-8000-000000000002'), pg_temp.aud('admin'), pg_temp.snap(9))),
          pg_temp.ok(), 'ALLOW: a transfer approval writes the destination store in the same call');
select is((select r.status || '|' || (r.admin_assigned_detachment_id = 'c6c6c6c6-0000-4000-8000-000000000002')::text from public.guard_requests r where r.id = pg_temp.q(9)), 'approved|true', 'ALLOW: ... status approved and the destination landed together');
-- key / edge allowlists (22023)
select throws_ok(pg_temp.tr(10, 'pending', '{"status":"approved","materialized_movement_id":null}', pg_temp.aud('admin'), pg_temp.snap(10)), '22023', null, 'DENY: materialized_movement_id is not an updatable key');
select throws_ok(pg_temp.tr(10, 'pending', '{"status":"approved","admin_note":"x"}', pg_temp.aud('admin'), pg_temp.snap(10)), '22023', null, 'DENY: admin_note belongs to the flag edge only');
select throws_ok(pg_temp.tr(10, 'pending', '{"status":"approved","start_date":"2030-01-01"}', pg_temp.aud('admin'), pg_temp.snap(10)), '22023', null, 'DENY: the approve edge cannot change dates');
select throws_ok(pg_temp.tr(10, 'pending', '{"status":"approved"}', pg_temp.aud('admin'), pg_temp.snap(10, '{"admin_note":"x"}')), '22023', null, 'DENY: an unknown expected key');
select throws_ok(pg_temp.tr(11, 'cancelled', '{"status":"pending"}', pg_temp.aud('admin')), '22023', null, 'DENY: cancelled -> pending is not an edge');
select throws_ok(pg_temp.tr(12, 'approved', '{"status":"flagged","admin_note":"x"}', pg_temp.aud('admin')), '22023', null, 'DENY: approved -> flagged is not an edge');
select throws_ok(pg_temp.tr(10, 'pending', '{"status":"pending","admin_note":"x"}', pg_temp.aud('admin')), '22023', null, 'DENY: an edit in place must carry dates or reason');
select is(pg_temp.st(10), 'pending|20|-|0|0', 'DENY x7: nothing written to request 10');
select is(pg_temp.go(pg_temp.tr(10, 'pending', '{"status":"flagged","admin_note":"x"}', pg_temp.aud('admin', 'x'))), pg_temp.ok(), 'ALLOW twin of the allowlist denies: a plain flag of request 10');
-- the reserved audit reason: the audit policy refuses, the WHOLE call rolls back
select throws_ok(pg_temp.tr(14, 'pending', '{"status":"flagged","admin_note":"x"}', pg_temp.aud('admin', 'materialization blocked: x')), '42501', null, 'DENY: a reserved audit reason is refused by the audit policy ...');
select is(pg_temp.st(14), 'pending|20|-|0|0', 'DENY: ... and the status UPDATE rolled back with it (atomic)');
select is(pg_temp.go(pg_temp.tr(14, 'pending', '{"status":"flagged","admin_note":"x"}', pg_temp.aud('admin', 'ordinary reason'))), pg_temp.ok(), 'ALLOW twin: the same call with an ordinary reason');

-- ===== the filer ===================================================================================================================
select pg_temp.as_user(pg_temp.u('fil'));
select throws_ok(pg_temp.tr(8, 'pending', '{"status":"approved"}', pg_temp.aud('supervisor'), pg_temp.snap(8)), '42501', null, 'DENY: a filer cannot approve through the RPC either (the filer write guard judges it)');
select is(pg_temp.st(8), 'pending|20|-|0|0', 'DENY: nothing written (twin: the admin approve of request 1)');
select is(pg_temp.go(pg_temp.tr(30, 'pending', jsonb_build_object('status', 'cancelled', 'cancelled_at', now(), 'cancelled_by', pg_temp.u('oth'), 'cancelled_actor_role', 'supervisor'), pg_temp.aud('supervisor', 'no longer needed'))),
          pg_temp.ok(), 'ALLOW: a filer cancels their own unlinked request (cancelled_by is forced to the caller even when the caller sent someone else)');
select is((select (r.cancelled_by = pg_temp.u('fil'))::text from public.guard_requests r where r.id = pg_temp.q(30)) || '|' || pg_temp.audit_last(30), 'true|pending>cancelled|supervisor|false', 'F5: cancelled_by is the caller; the audit row is the supervisor row');
-- revise of a flagged swap request: the dates change, so the votes are replaced by the seed trigger with the DERIVED set (the RPC's p_coguards list is
-- accepted and ignored since 20261216100000); a list that names only two of the three store guards changes nothing about the result
select is(pg_temp.vote_ids(16), '901:no_response,902:no_response,903:no_response', 'fixture: request 16 carries its three derived votes (seeded by the trigger)');
select is(pg_temp.go(pg_temp.tr(16, 'flagged', jsonb_build_object('status', 'pending', 'flagged_at', null, 'flagged_by', null, 'start_date', pg_temp.today() + 30, 'end_date', pg_temp.today() + 30, 'reason', 'new reason'),
                                pg_temp.aud('supervisor', 'revised'), pg_temp.snap(16), array['c6c6c6c6-0000-4000-8000-000000000902', 'c6c6c6c6-0000-4000-8000-000000000903']::uuid[])),
          pg_temp.ok(), 'ALLOW: the filer resubmits a flagged swap request with new dates (and a two-guard list)');
select is(pg_temp.st(16) || '|' || pg_temp.vote_ids(16) || '|' || pg_temp.audit_last(16), 'pending|30|new reason|1|3|901:no_response,902:no_response,903:no_response|flagged>pending|supervisor|false', 'ALLOW: votes REPLACED by the trigger with the FULL derived set (the list is ignored), flag wiped, audit flagged>pending');
-- same dates: the votes are kept, even with a different list
select is(pg_temp.go(pg_temp.tr(17, 'flagged', jsonb_build_object('status', 'pending', 'flagged_at', null, 'flagged_by', null, 'start_date', pg_temp.today() + 20, 'end_date', pg_temp.today() + 20, 'reason', 'only the reason'),
                                pg_temp.aud('supervisor', 'revised'), pg_temp.snap(17), array['c6c6c6c6-0000-4000-8000-000000000903']::uuid[])),
          pg_temp.ok(), 'ALLOW: a revise that changes only the reason');
select is(pg_temp.st(17) || '|' || pg_temp.vote_ids(17), 'pending|20|only the reason|1|3|901:no_response,902:no_response,903:no_response', 'ALLOW twin of the re-seed: same dates, the votes are KEPT');
-- the Codex P1-2 interleave, serialized: B revises first, then A's call (A's snapshot) is refused and A's list is not applied
select is(pg_temp.go(pg_temp.tr(18, 'flagged', jsonb_build_object('status', 'pending', 'flagged_at', null, 'flagged_by', null, 'start_date', pg_temp.today() + 40, 'end_date', pg_temp.today() + 40, 'reason', 'B'),
                                pg_temp.aud('supervisor', 'B'), pg_temp.snap(18), array['c6c6c6c6-0000-4000-8000-000000000903']::uuid[])), pg_temp.ok(), 'interleave: revise B commits');
select is(pg_temp.go(pg_temp.tr(18, 'pending', jsonb_build_object('start_date', pg_temp.today() + 20, 'end_date', pg_temp.today() + 20, 'reason', 'A'),
                                pg_temp.aud('supervisor', 'A'), jsonb_build_object('start_date', pg_temp.today() + 20, 'end_date', pg_temp.today() + 20, 'reason', null),
                                array['c6c6c6c6-0000-4000-8000-000000000901']::uuid[])), pg_temp.conflict('request_changed'), 'DENY: revise A, which read the old values, is refused (request_changed)');
select is(pg_temp.st(18) || '|' || pg_temp.vote_ids(18), 'pending|40|B|1|3|901:no_response,902:no_response,903:no_response', 'DENY: A changed nothing, B''s dates and votes stand (votes untouched, no second audit row)');
-- an edit in place of a pending request
select is(pg_temp.go(pg_temp.tr(19, 'pending', jsonb_build_object('start_date', pg_temp.today() + 25, 'end_date', pg_temp.today() + 25, 'reason', 'edited'),
                                pg_temp.aud('supervisor', 'edited in place'), pg_temp.snap(19), array['c6c6c6c6-0000-4000-8000-000000000901', 'c6c6c6c6-0000-4000-8000-000000000903']::uuid[])),
          pg_temp.ok(), 'ALLOW: edit in place of a pending swap request');
select is(pg_temp.st(19) || '|' || pg_temp.vote_ids(19) || '|' || pg_temp.audit_last(19), 'pending|25|edited|1|3|901:no_response,902:no_response,903:no_response|pending>pending|supervisor|false', 'ALLOW: dates changed, votes replaced with the full derived set (the list named two guards), audit row pending>pending');
-- co-guard rules
-- 20261216100000: p_coguards is accepted and IGNORED (the database derives the co-guards): no list, an empty list, a list of foreign guards and a list on a
-- non-revise edge all succeed; the dates-changing revises re-seed the FULL derived set (before: 22023 without a list, an empty list = delete only, F4 filtering)
select is(pg_temp.go(pg_temp.tr(21, 'pending', jsonb_build_object('start_date', pg_temp.today() + 26, 'end_date', pg_temp.today() + 26), pg_temp.aud('supervisor', 'e'), pg_temp.snap(21))),
          pg_temp.ok(), 'ALLOW: the dates changed on a swap request and NO co-guard list came (it was a 22023 before: the list is ignored now)');
select is(pg_temp.st(21) || '|' || pg_temp.vote_ids(21), 'pending|26|-|1|3|901:no_response,902:no_response,903:no_response', 'ALLOW: the full derived set was re-seeded');
select is(pg_temp.go(pg_temp.tr(35, 'pending', jsonb_build_object('start_date', pg_temp.today() + 26, 'end_date', pg_temp.today() + 26), pg_temp.aud('supervisor', 'e'), pg_temp.snap(35), '{}'::uuid[])),
          pg_temp.ok(), 'ALLOW twin: an EMPTY list (it meant "delete only" before)');
select is(pg_temp.vote_ids(35), '901:no_response,902:no_response,903:no_response', 'ALLOW: ... the votes are the full derived set, never emptied');
-- a list naming another store's guard and the subject guard (F4 filtered them before): ignored, the derived set is the same
select is(pg_temp.go(pg_temp.tr(22, 'pending', jsonb_build_object('start_date', pg_temp.today() + 27, 'end_date', pg_temp.today() + 27, 'reason', 'f4'), pg_temp.aud('supervisor', 'e'), pg_temp.snap(22),
                                array['c6c6c6c6-0000-4000-8000-000000000904', pg_temp.g(22), 'c6c6c6c6-0000-4000-8000-000000000903']::uuid[])), pg_temp.ok(), 'ALLOW: a revise whose list names another store''s guard and the subject guard');
select is(pg_temp.vote_ids(22), '901:no_response,902:no_response,903:no_response', 'the derived set again: never the other-store guard or the subject guard, whatever the list said');
-- a list on a non-revise edge (it was a 22023 before): the filer cancels request 23 with a list; the cancel proceeds and the rows are left as they were
select is(pg_temp.go(pg_temp.tr(23, 'pending', jsonb_build_object('status', 'cancelled', 'cancelled_at', now(), 'cancelled_by', pg_temp.u('fil'), 'cancelled_actor_role', 'supervisor'), pg_temp.aud('supervisor', 'no longer needed'),
                                '{}', array['c6c6c6c6-0000-4000-8000-000000000901']::uuid[])), pg_temp.ok(), 'ALLOW: a co-guard list on a non-revise edge is ignored (a filer cancel with a list)');
select is(pg_temp.st(23) || '|' || pg_temp.vote_ids(23), 'cancelled|20|-|1|3|901:no_response,902:no_response,903:no_response', 'ALLOW: the request is cancelled and its votes were left untouched (decided requests keep their history)');
-- old-code two-call sequence (the deploy window): a direct status UPDATE, then the filer's audit INSERT with to_status = the new status, still passes
select lives_ok($s$ update public.guard_requests set status = 'cancelled', cancelled_at = now(), cancelled_by = 'c6c6c6c6-0000-4000-8000-0000000000b1', cancelled_actor_role = 'supervisor'
                      where id = 'f6f6f6f6-0000-4000-8000-000000000031' $s$, 'old two-call sequence, call 1: the filer''s direct cancel UPDATE');
select lives_ok($s$ insert into public.guard_request_audit (request_id, from_status, to_status, actor_id, actor_role)
                      values ('f6f6f6f6-0000-4000-8000-000000000031', 'pending', 'cancelled', 'c6c6c6c6-0000-4000-8000-0000000000b1', 'supervisor') $s$, 'old two-call sequence, call 2: its audit INSERT (to_status = the request''s current status) passes the re-bound policy');
select throws_ok($s$ insert into public.guard_request_audit (request_id, from_status, to_status, actor_id, actor_role)
                      values ('f6f6f6f6-0000-4000-8000-000000000033', 'pending', 'cancelled', 'c6c6c6c6-0000-4000-8000-0000000000b1', 'supervisor') $s$, '42501', null, 'the interleave the binding exists for: an audit INSERT whose to_status is not the request''s current status (request 33 is still pending) is refused');

-- ===== D1 / F2 / R2-3: a moved guard ===============================================================================================
select is(pg_temp.go(pg_temp.tr(25, 'approved', jsonb_build_object('status', 'cancelled', 'cancelled_at', now(), 'cancelled_by', pg_temp.u('fil'), 'cancelled_actor_role', 'supervisor'), pg_temp.aud('supervisor', 'x'))),
          pg_temp.conflict('already_moved'), 'D1 DENY: a filer cancels an APPROVED request whose guard was moved (twin: request 30, no link, cancelled above)');
select is(pg_temp.go(pg_temp.tr(29, 'pending', jsonb_build_object('status', 'cancelled', 'cancelled_at', now(), 'cancelled_by', pg_temp.u('fil'), 'cancelled_actor_role', 'supervisor'), pg_temp.aud('supervisor', 'x'))),
          pg_temp.conflict('already_moved'), 'R2-3 DENY: a filer cancels a PENDING request that still carries a movement link (the guard_out leftover)');
select is(pg_temp.st(25) || '|' || pg_temp.st(29), 'approved|-10|-|1|0|pending|-10|-|1|0', 'D1 / R2-3: nothing written (status unchanged, no audit row added)');
select pg_temp.as_user(pg_temp.u('adm'));
select is(pg_temp.go(pg_temp.tr(26, 'approved', jsonb_build_object('status', 'cancelled', 'cancelled_at', now(), 'cancelled_by', pg_temp.u('adm'), 'cancelled_actor_role', 'admin'), pg_temp.aud('admin', 'x'))),
          pg_temp.conflict('already_moved'), 'F2 DENY: even an ADMIN cannot cancel a moved request through this RPC (the restore RPC is the only path)');
select is(pg_temp.go(pg_temp.tr(27, 'approved', jsonb_build_object('status', 'pending', 'approved_at', null, 'approved_by', null), pg_temp.aud('admin'))),
          pg_temp.conflict('already_moved'), 'F2 DENY: ... nor undo its approval through this RPC');
select is(pg_temp.go(pg_temp.tr(28, 'approved', jsonb_build_object('status', 'cancelled', 'cancelled_at', now(), 'cancelled_by', pg_temp.u('adm'), 'cancelled_actor_role', 'admin'), pg_temp.aud('admin', 'x'),
                                '{"materialized_movement_id":null}')), pg_temp.conflict('request_changed'), 'DENY: a cancel decided on a stale read (it read no link, one was stamped since) is request_changed');
select is(pg_temp.go(pg_temp.tr(34, 'pending', jsonb_build_object('status', 'cancelled', 'cancelled_at', now(), 'cancelled_by', pg_temp.u('adm'), 'cancelled_actor_role', 'admin'), pg_temp.aud('admin', 'cleanup'))),
          pg_temp.ok(), 'R2-3 ALLOW twin: an admin cancels the linked PENDING request (source status pending, not leaving approved)');
-- the restore RPC is still the admin's path (twin of the F2 denies) and still obeys the re-bound audit policy
-- #2900 PR 4 (conversion rule): the restore is gm_revert_request_bound (SECURITY DEFINER, Deployment editors only); the guard, the store, the actor and the role are derived, never sent
select is((select (public.gm_revert_request_bound(pg_temp.q(26), 'approved',
            jsonb_build_object('status', 'cancelled', 'cancelled_at', now()),
            jsonb_build_object('reason', 'x'), false, null, p_expected_movement_id => (select r.materialized_movement_id from public.guard_requests r where r.id = pg_temp.q(26)), p_expected_restore_det => (select case when r2.request_type = 'transfer' then r2.detachment_id end from public.guard_requests r2 where r2.id = pg_temp.q(26))))->>'status'), 'restored',
          'F2 ALLOW twin: the admin''s cancel through gm_revert_request_bound restores the guard');
select is(pg_temp.st(26), 'cancelled|-10|-|2|0', 'F2 ALLOW: ... and the request is cancelled with its audit row');
-- owner decision 2026-12-13: an admin's cancel is ALWAYS stamped 'admin', also on the restore path when the editor filed the request. Catches the stamp and the audit row saying 'supervisor' for the filer (the app routes its notices as admin).
select is((select (public.gm_revert_request_bound(pg_temp.q(74), 'approved',
            jsonb_build_object('status', 'cancelled', 'cancelled_at', now()),
            jsonb_build_object('reason', 'x'), false, null, p_expected_movement_id => (select r.materialized_movement_id from public.guard_requests r where r.id = pg_temp.q(74)), p_expected_restore_det => null))->>'status'), 'restored',
          'ROLE ALLOW: the Deployment editor cancels a materialized request they filed themselves through the restore RPC');
select is((select r.cancelled_actor_role from public.guard_requests r where r.id = pg_temp.q(74)) || '|' || (select a.actor_role from public.guard_request_audit a where a.request_id = pg_temp.q(74) and a.to_status = 'cancelled'),
          'admin|admin', 'ROLE: the request stamp and the audit row both say admin for the editor-filer, not supervisor');
-- F6 (#3151): an admin who is ALSO the filer but cannot edit Deployment (adf is an unclassified admin) is refused by the restore RPC's Deployment-edit gate: it used to restore (supervisor audit row)
select pg_temp.as_user(pg_temp.u('adf'));
select throws_ok(format($q$ select public.gm_revert_request_bound(%L, 'approved',
            jsonb_build_object('status', 'cancelled', 'cancelled_at', now()),
            jsonb_build_object('reason', 'own'), false, null, p_expected_movement_id => (select r.materialized_movement_id from public.guard_requests r where r.id = %L), p_expected_restore_det => (select case when r2.request_type = 'transfer' then r2.detachment_id end from public.guard_requests r2 where r2.id = %L)) $q$,
            pg_temp.q(32), pg_temp.q(32), pg_temp.q(32)),
          '42501', 'Deployment edit access required', 'F6 DENY: an admin-tier FILER who cannot edit Deployment cannot cancel their own moved request through the restore RPC (it needs a Deployment editor)');
-- R2-2: an admin un-flag is status-only and needs NO snapshot; a revise (dates / reason) always does
select pg_temp.as_user(pg_temp.u('adm'));
select is(pg_temp.go(pg_temp.tr(20, 'flagged', '{"status":"pending","flagged_at":null,"flagged_by":null}', pg_temp.aud('admin'))), pg_temp.ok(), 'R2-2 ALLOW: the admin un-flags with no snapshot');
select is(pg_temp.st(20) || '|' || pg_temp.audit_last(20), 'pending|20|-|1|3|flagged>pending|admin|true', 'R2-2 ALLOW: ... pending, votes untouched, audit flagged>pending');
select throws_ok(pg_temp.tr(24, 'pending', jsonb_build_object('reason', 'x'), pg_temp.aud('admin')), '22023', null, 'R2-2 DENY: an edit that carries a reason but no snapshot is refused (twin: the status-only un-flag)');
select throws_ok(pg_temp.tr(20, 'pending', '{"status":"pending"}', pg_temp.aud('admin')), '22023', null, 'DENY: a pending -> pending call that carries no field at all');

-- ===== #2647 PR B: approve / flag / un-flag need Deployment edit; cancel, undo and the filer's own resubmit stay open ===============================
-- The editor's approve (request 1), flags (7, 10, 14) and un-flag (20) are asserted above. Here the restricted admin and the service key that names a user.
select pg_temp.as_user(pg_temp.u('rst'));
select throws_ok(pg_temp.tr(40, 'pending', '{"status":"approved"}', pg_temp.aud('admin'), pg_temp.snap(40)), '42501', 'guard request: this change needs Deployment edit access', 'DEP DENY a restricted admin approves through the RPC (twin: the editor''s approve of request 1)');
select throws_ok(pg_temp.tr(41, 'pending', '{"status":"flagged","admin_note":"x"}', pg_temp.aud('admin', 'x')), '42501', 'guard request: this change needs Deployment edit access', 'DEP DENY a restricted admin flags through the RPC (twin: the editor''s flag of request 10)');
select throws_ok(pg_temp.tr(42, 'flagged', '{"status":"pending","flagged_at":null,"flagged_by":null}', pg_temp.aud('admin')), '42501', 'guard request: this change needs Deployment edit access', 'DEP DENY a restricted admin un-flags a request another user filed (twin: the editor''s un-flag of request 20)');
select is(pg_temp.st(40) || ' ' || pg_temp.st(41) || ' ' || pg_temp.st(42), 'pending|20|-|0|0 pending|20|-|0|0 flagged|20|-|0|0', 'DEP DENY x3: status, audit rows and votes unchanged (the 42501 rolled the UPDATE back)');
select is(pg_temp.go(pg_temp.tr(43, 'pending', jsonb_build_object('status', 'cancelled', 'cancelled_at', now(), 'cancelled_by', pg_temp.u('rst'), 'cancelled_actor_role', 'admin'), pg_temp.aud('admin', 'not needed'))),
          pg_temp.ok(), 'DEP ALLOW a restricted admin cancels a pending request (the app lets any admin cancel)');
-- owner decision 2026-12-13: a restricted admin's cancel is ALWAYS stamped cancelled_actor_role = 'admin', whether or not they filed the request. Catches a restricted admin writing 'supervisor' (or no role) on a cancel.
select throws_ok(pg_temp.tr(70, 'pending', jsonb_build_object('status', 'cancelled', 'cancelled_at', now(), 'cancelled_by', pg_temp.u('rst'), 'cancelled_actor_role', 'supervisor'), pg_temp.aud('admin', 'not needed')), '42501', 'guard request: this change needs Deployment edit access', 'ROLE DENY a restricted admin cancels another user''s request stamped supervisor (twin: request 43, stamped admin)');
select throws_ok(pg_temp.tr(71, 'pending', jsonb_build_object('status', 'cancelled', 'cancelled_at', now(), 'cancelled_by', pg_temp.u('rst'), 'cancelled_actor_role', null), pg_temp.aud('admin', 'not needed')), '42501', 'guard request: this change needs Deployment edit access', 'ROLE DENY a restricted admin cancels with no actor role stamped');
select is(pg_temp.go(pg_temp.tr(72, 'pending', jsonb_build_object('status', 'cancelled', 'cancelled_at', now(), 'cancelled_by', pg_temp.u('rst'), 'cancelled_actor_role', 'admin'), pg_temp.aud('admin', 'not needed'))), pg_temp.ok(), 'ROLE ALLOW a restricted admin cancels a request THEY filed, stamped admin');
select throws_ok(pg_temp.tr(73, 'pending', jsonb_build_object('status', 'cancelled', 'cancelled_at', now(), 'cancelled_by', pg_temp.u('rst'), 'cancelled_actor_role', 'supervisor'), pg_temp.aud('supervisor', 'not needed')), '42501', 'guard request: this change needs Deployment edit access', 'ROLE DENY a restricted admin cancels a request THEY filed stamped supervisor (the filer is an admin first)');
select is(pg_temp.go(pg_temp.tr(44, 'approved', '{"status":"pending","approved_at":null,"approved_by":null}', pg_temp.aud('admin'))), pg_temp.ok(), 'DEP ALLOW a restricted admin undoes an approval');
select is(pg_temp.st(43) || ' ' || pg_temp.st(44), 'cancelled|20|-|1|0 pending|20|-|1|0', 'DEP ALLOW: both landed with their one audit row');
select is(pg_temp.go(pg_temp.tr(45, 'flagged', '{"status":"pending","flagged_at":null,"flagged_by":null}', pg_temp.aud('supervisor'))), pg_temp.ok(), 'DEP ALLOW a restricted admin who FILED the request resubmits their own flagged request');
select pg_temp.as_user(pg_temp.u('fil'));
select throws_ok(pg_temp.tr(46, 'pending', '{"status":"approved"}', pg_temp.aud('supervisor'), pg_temp.snap(46)), '42501', 'guard request: this change is reserved for an administrator', 'DEP DENY a supervisor who filed the request approves it: the non-admin path and its OLD message are unchanged');
-- a service key naming a user is that user
reset role;
set local role service_role;
select pg_temp.as_named(pg_temp.u('rst'));
select throws_ok(pg_temp.tr(47, 'pending', '{"status":"approved"}', pg_temp.aud('admin'), pg_temp.snap(47)), '42501', 'guard request: this change needs Deployment edit access', 'DEP DENY a service key naming the restricted admin approves through the RPC');
select pg_temp.as_named(pg_temp.u('ina'));
select throws_ok(pg_temp.tr(49, 'pending', '{"status":"approved"}', pg_temp.aud('admin'), pg_temp.snap(49)), '42501', 'guard request: this change is reserved for an administrator', 'DEP DENY a service key naming an INACTIVE editor approves through the RPC');
select pg_temp.as_named(pg_temp.u('adm'));
select is(pg_temp.go(pg_temp.tr(48, 'pending', '{"status":"approved"}', pg_temp.aud('admin'), pg_temp.snap(48))), pg_temp.ok(), 'DEP ALLOW twin: a service key naming the editor approves through the RPC');
reset role;
select is(pg_temp.st(40) || ' ' || pg_temp.st(47) || ' ' || pg_temp.st(49) || ' ' || (select count(*)::text from public.guard_request_licence_overrides where request_id in (pg_temp.q(40), pg_temp.q(47), pg_temp.q(49))),
          'pending|20|-|0|0 pending|20|-|0|0 pending|20|-|0|0 0', 'DEP DENY: no refused approval left a status change, an audit row or an override row');

-- ===== not signed in ==============================================================================================================
reset role;
set local role service_role;
select set_config('request.jwt.claims', '', true);
select throws_ok(pg_temp.tr(24, 'pending', '{"status":"flagged","admin_note":"x"}', pg_temp.aud('admin')), '42501', null, 'DENY: service_role has no auth.uid(), so no actor for the audit row (twin: the signed-in admin flag of request 7)');
reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok(pg_temp.tr(24, 'pending', '{"status":"flagged","admin_note":"x"}', pg_temp.aud('admin')), '42501', null, 'DENY: anon holds no EXECUTE');
reset role;
select set_config('request.jwt.claims', '', true);

select * from finish();
rollback;
