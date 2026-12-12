-- Proof for the closed-store refusal on Guard Request materialization (PR 3b-1, task B8; migration
-- 20261128100100_closed_store_request_awol_dmc.sql; plan docs/superpowers/plans/2026-11-11-revert-closed-store-guard.md, Rev 4 resolution
-- P1-2). Run by `supabase test db` on the replayed schema as the privileged connection (both functions are DEFINER; the grants are asserted
-- from the catalog and by has_function_privilege).
--
--   materialize_one_request(request, actor_role): a `transfer` whose admin-assigned target store is terminated raises EWT02 (message and
--     DETAIL name the store and its end date); NOTHING is written (request stays approved, no movement, guard untouched). The terminal-guard
--     block (EWT01) still wins; an open target and every non-transfer type behave as before; a transfer onto the store the guard already
--     sits on is not a NEW placement and goes through.
--   cron_materialize_due_requests(p_emit_store_closed boolean DEFAULT false): same RETURNS TABLE. With false (the old app, during the
--     migration-first interval) a closed-target transfer is only SKIPPED: no breadcrumb, no event, no movement. With true it is
--     breadcrumbed once ('materialization blocked: target store closed (<store>, <end_date>)') and returned as the event
--     'blocked_store_closed'; the other due requests materialize and auto-return in the same run. The discovery-to-loop race (store closed
--     between the two, reported in the SAME run through the EWT02 handler) is the sql-arms spec 20261128100100-materialize-store-closed-race.
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(105);

insert into auth.users (id, email, aud, role) values
  ('b8b8b8b8-0000-4000-8000-0000000000a1', 'pgtap-rq-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('b8b8b8b8-0000-4000-8000-0000000000c1', 'pgtap-rq-super@pgtap.invalid', 'authenticated', 'authenticated'),
  ('b8b8b8b8-0000-4000-8000-0000000000a2', 'pgtap-rq-admin-inactive@pgtap.invalid', 'authenticated', 'authenticated'),
  ('b8b8b8b8-0000-4000-8000-0000000000a3', 'pgtap-rq-admin-editor@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'],      status = 'active' where id = 'b8b8b8b8-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['supervisor'], status = 'active' where id = 'b8b8b8b8-0000-4000-8000-0000000000c1';
update public.profiles set roles = array['admin'],      status = 'inactive' where id = 'b8b8b8b8-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['admin', 'super_admin'], status = 'active' where id = 'b8b8b8b8-0000-4000-8000-0000000000a3';   -- a Deployment editor (#2647); a1 is an admin with NO classification
insert into public.clients (id, name) values ('b8b8b8b8-0000-4000-8000-0000000000d1', 'pgTAP RQ Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('b8b8b8b8-0000-4000-8000-000000000001', 'pgTAP RQ Open',  'NCR', 'Pgtap City', 'b8b8b8b8-0000-4000-8000-0000000000d1', '2025-01-01'),
  ('b8b8b8b8-0000-4000-8000-000000000002', 'pgTAP RQ Other', 'NCR', 'Pgtap City', 'b8b8b8b8-0000-4000-8000-0000000000d1', '2025-01-01');
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date) values
  ('b8b8b8b8-0000-4000-8000-000000000003', 'pgTAP RQ Closed', 'NCR', 'Pgtap City', 'b8b8b8b8-0000-4000-8000-0000000000d1', '2025-01-01', 'terminated', '2026-10-31');

create function pg_temp.sid(p text) returns uuid language sql immutable as $f$
  select case p when 'open'   then 'b8b8b8b8-0000-4000-8000-000000000001'::uuid when 'other' then 'b8b8b8b8-0000-4000-8000-000000000002'::uuid
                when 'closed' then 'b8b8b8b8-0000-4000-8000-000000000003'::uuid end
$f$;
create function pg_temp.g(n int) returns uuid language sql immutable as $f$ select ('e8e8e8e8-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.q(n int) returns uuid language sql immutable as $f$ select ('f8f8f8f8-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.today() returns date language sql as $f$ select (now() at time zone 'Asia/Manila')::date $f$;
-- guard n in p_status at p_store, with an APPROVED request of p_type starting p_days days from today (negative = in the past); transfers carry a target store
create function pg_temp.mk(n int, p_status text, p_store text, p_type text, p_days int, p_target text default null) returns void language plpgsql as $f$
begin
  insert into public.employees (id, employee_type, status, detachment_id) values (pg_temp.g(n), 'guard', p_status, pg_temp.sid(p_store));
  insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted,
                                     admin_assigned_detachment_id, approved_by, approved_at)
  values (pg_temp.q(n), p_type, 'approved', pg_temp.g(n), 'b8b8b8b8-0000-4000-8000-0000000000c1', pg_temp.sid(p_store), pg_temp.today() + p_days,
          case when p_type = 'transfer' then null else pg_temp.today() + p_days + 1 end, pg_temp.today() - 12,
          case when p_target is null then null else pg_temp.sid(p_target) end, 'b8b8b8b8-0000-4000-8000-0000000000a1', now());
end $f$;
create function pg_temp.mat(n int) returns jsonb language plpgsql as $f$   -- materialize_one_request, a raise shown as a value
begin return jsonb_build_object('r', case when public.materialize_one_request(pg_temp.q(n)) is null then 'null' else 'id' end);
exception when others then return jsonb_build_object('sqlstate', sqlstate); end $f$;
create function pg_temp.mat_diag(n int) returns jsonb language plpgsql as $f$   -- the EWT02 message and DETAIL
declare v_msg text; v_detail text;
begin perform public.materialize_one_request(pg_temp.q(n)); return null;
exception when others then
  get stacked diagnostics v_msg = message_text, v_detail = pg_exception_detail;
  return jsonb_build_object('sqlstate', sqlstate, 'msg', v_msg, 'detail', v_detail);
end $f$;
create function pg_temp.st(n int) returns text language sql as $f$   -- 'guard status|store|movements|request status|materialized?|audit rows'
  select e.status || '|' || coalesce(case e.detachment_id when 'b8b8b8b8-0000-4000-8000-000000000001' then 'open' when 'b8b8b8b8-0000-4000-8000-000000000002' then 'other'
                                                         when 'b8b8b8b8-0000-4000-8000-000000000003' then 'closed' end, '-')
         || '|' || (select count(*) from public.guard_movement_reports m where m.guard_id = e.id)::text
         || '|' || r.status || '|' || (r.materialized_movement_id is not null)::text
         || '|' || (select count(*) from public.guard_request_audit a where a.request_id = r.id)::text
    from public.employees e join public.guard_requests r on r.subject_guard_id = e.id where e.id = pg_temp.g(n) and r.id = pg_temp.q(n)
$f$;

-- ===== shape and grants ==============================================================================================================
select is((select p.prosecdef from pg_proc p where p.oid = to_regprocedure('public.materialize_one_request(uuid, text)')), true, 'materialize_one_request: SECURITY DEFINER');
select ok((select 'search_path=public, pg_catalog' = any (p.proconfig) from pg_proc p where p.oid = to_regprocedure('public.materialize_one_request(uuid, text)')),
          'materialize_one_request: search_path pinned (h33)');
select ok(not has_function_privilege('anon', 'public.materialize_one_request(uuid, text)', 'execute')
          and has_function_privilege('authenticated', 'public.materialize_one_request(uuid, text)', 'execute')
          and has_function_privilege('service_role', 'public.materialize_one_request(uuid, text)', 'execute'),
          'materialize_one_request: ACL unchanged (authenticated + service_role, not anon)');
select is((select count(*)::int from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
            where p.oid = to_regprocedure('public.materialize_one_request(uuid, text)') and a.grantee = 0), 0, 'materialize_one_request: PUBLIC has no EXECUTE');
select is(to_regprocedure('public.cron_materialize_due_requests()'), null, 'cron: the argument-less function is gone (no overload left)');
select isnt(to_regprocedure('public.cron_materialize_due_requests(boolean)'), null, 'cron: cron_materialize_due_requests(boolean) exists');
select is((select pg_get_function_arguments(p.oid) from pg_proc p where p.oid = to_regprocedure('public.cron_materialize_due_requests(boolean)')),
          'p_emit_store_closed boolean DEFAULT false', 'cron: the flag defaults to false (the old app''s argument-less call resolves to it)');
select is((select pg_get_function_result(p.oid) from pg_proc p where p.oid = to_regprocedure('public.cron_materialize_due_requests(boolean)')),
          'TABLE(out_event text, out_request_id uuid, out_guard_status text)', 'cron: the RETURNS TABLE shape is unchanged');
select is((select p.prosecdef from pg_proc p where p.oid = to_regprocedure('public.cron_materialize_due_requests(boolean)')), true, 'cron: SECURITY DEFINER');
select ok((select 'search_path=public, pg_catalog' = any (p.proconfig) from pg_proc p where p.oid = to_regprocedure('public.cron_materialize_due_requests(boolean)')),
          'cron: search_path pinned (h33)');
select ok(not has_function_privilege('anon', 'public.cron_materialize_due_requests(boolean)', 'execute')
          and not has_function_privilege('authenticated', 'public.cron_materialize_due_requests(boolean)', 'execute')
          and has_function_privilege('service_role', 'public.cron_materialize_due_requests(boolean)', 'execute'),
          'cron: service_role only (h28)');
select is((select count(*)::int from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
            where p.oid = to_regprocedure('public.cron_materialize_due_requests(boolean)') and a.grantee = 0), 0, 'cron: PUBLIC has no EXECUTE');

-- ===== materialize_one_request ========================================================================================================
-- requests start 10 days back: outside the cron's 3-day catch-up window, so the cron section below never sees them
select pg_temp.mk(1, 'on_duty', 'other',  'transfer', -10, 'closed');   -- closed target: refused
select pg_temp.mk(2, 'on_duty', 'other',  'transfer', -10, 'open');     -- open target: materializes
select pg_temp.mk(3, 'on_duty', 'closed', 'vacation_leave', -10);       -- non-transfer, guard on a closed store: unchanged
select pg_temp.mk(4, 'resigned', 'other', 'transfer', -10, 'closed');   -- permanently out AND closed target: EWT01 wins
select pg_temp.mk(5, 'on_duty', 'closed', 'transfer', -10, 'closed');   -- already on that closed store: not a NEW placement
select pg_temp.mk(6, 'on_duty', 'other',  'transfer', -10, 'closed');   -- DETAIL / message probe

select is(pg_temp.mat(1), jsonb_build_object('sqlstate', 'EWT02'), 'materialize: a transfer onto a closed store raises EWT02');
select is(pg_temp.st(1), 'on_duty|other|0|approved|false|0', 'materialize: the refusal wrote nothing (guard untouched, no movement, still approved, no audit row)');
select is(pg_temp.mat_diag(6)->>'sqlstate', 'EWT02', 'materialize: the diagnostics carry EWT02');
select ok(pg_temp.mat_diag(6)->>'msg' like '%pgTAP RQ Closed%' and pg_temp.mat_diag(6)->>'msg' like '%2026-10-31%', 'materialize: the message names the store and its end date');
select is((pg_temp.mat_diag(6)->>'detail')::jsonb ->> 'detachment_name', 'pgTAP RQ Closed', 'materialize: the DETAIL (json) names the store');
select is((pg_temp.mat_diag(6)->>'detail')::jsonb ->> 'end_date', '2026-10-31', 'materialize: the DETAIL (json) carries the end date');
select is((pg_temp.mat_diag(6)->>'detail')::jsonb ->> 'detachment_id', 'b8b8b8b8-0000-4000-8000-000000000003', 'materialize: the DETAIL (json) carries the store id');
select is(pg_temp.mat(2), jsonb_build_object('r', 'id'), 'materialize: an open target materializes as today');
select is(pg_temp.st(2), 'on_duty|open|1|approved|true|1', 'materialize: guard moved, movement filed, request linked, audit row written');
select is(pg_temp.mat(2), jsonb_build_object('r', 'id'), 'materialize: a second call is the idempotent early return');
select is(pg_temp.st(2), 'on_duty|open|1|approved|true|1', 'materialize: ... and writes nothing more');
select is(pg_temp.mat(3), jsonb_build_object('r', 'id'), 'materialize: a non-transfer request is unchanged (leave on a closed-store guard)');
select is(pg_temp.st(3), 'on_vacation_leave|closed|1|approved|true|1', 'materialize: ... status flipped, store untouched');
select is(pg_temp.mat(4), jsonb_build_object('sqlstate', 'EWT01'), 'materialize: the terminal-guard block (EWT01) still wins over the closed-store check');
select is(pg_temp.st(4), 'resigned|other|0|approved|false|0', 'materialize: ... nothing written');
select is(pg_temp.mat(5), jsonb_build_object('r', 'id'), 'materialize: a transfer onto the closed store the guard already sits on is not a new placement');

-- ===== the caller gate (the admin tier, was the literal 'admin'): the same callers are allowed and denied, as the real role =============
select pg_temp.mk(7, 'on_duty', 'other', 'transfer', -10, 'open');
select pg_temp.mk(8, 'on_duty', 'other', 'transfer', -10, 'open');
select pg_temp.mk(9, 'on_duty', 'other', 'transfer', -10, 'open');
select pg_temp.mk(10, 'on_duty', 'other', 'transfer', -10, 'open');
create temp table t_gate(k text primary key, reply jsonb);
grant all on t_gate to authenticated;
create function pg_temp.mat_msg(n int) returns jsonb language plpgsql as $f$
begin return jsonb_build_object('r', case when public.materialize_one_request(pg_temp.q(n)) is null then 'null' else 'id' end);
exception when others then return jsonb_build_object('sqlstate', sqlstate, 'msg', sqlerrm); end $f$;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b8b8b8b8-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into t_gate values ('admin', pg_temp.mat_msg(7));
select set_config('request.jwt.claims', '{"sub":"b8b8b8b8-0000-4000-8000-0000000000c1","role":"authenticated"}', true);
insert into t_gate values ('supervisor', pg_temp.mat_msg(8));
select set_config('request.jwt.claims', '{"sub":"b8b8b8b8-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
insert into t_gate values ('inactive', pg_temp.mat_msg(9));
select set_config('request.jwt.claims', '{"sub":"b8b8b8b8-0000-4000-8000-0000000000a3","role":"authenticated"}', true);
insert into t_gate values ('editor', pg_temp.mat_msg(10));
reset role;
select set_config('request.jwt.claims', '', true);   -- the cron below runs headless (no session)
select is((select reply from t_gate where k = 'admin'), jsonb_build_object('sqlstate', '42501', 'msg', 'Forbidden: Deployment edit access required to post a guard request'),
          '#2647 caller gate: an active admin with NO classification (cannot edit Deployment) is refused 42501 with the fixed message');
select is((select reply from t_gate where k = 'editor'), jsonb_build_object('r', 'id'), '#2647 caller gate: an active Deployment editor (super admin) can still materialize');
select is((select reply->>'msg' from t_gate where k = 'supervisor'), 'Forbidden: admin role required to call materialize_one_request', 'caller gate: a supervisor session is still denied');
select is((select reply->>'sqlstate' from t_gate where k = 'inactive'), '42501', 'caller gate: an inactive admin session is still denied (account is not active)');

-- ===== the audit role is derived, never taken from the caller (#2900 PR 4, G9) ==========================================================
-- Failure caught: a Deployment editor who calls the RPC directly stamps 'cron' (or 'supervisor') on the posting's audit row because p_actor_role was trusted;
-- the system path must still write 'cron'. 71/72 are filed by a supervisor who is NOT the caller; 74 is filed by the caller (the only way to 'supervisor').
select pg_temp.mk(71, 'on_duty', 'other', 'transfer', -10, 'open');
select pg_temp.mk(72, 'on_duty', 'other', 'transfer', -10, 'open');
select pg_temp.mk(73, 'on_duty', 'other', 'transfer', -10, 'open');
select pg_temp.mk(74, 'on_duty', 'other', 'transfer', -10, 'open');
update public.guard_requests set filing_supervisor_id = 'b8b8b8b8-0000-4000-8000-0000000000a3' where id = pg_temp.q(74);
create function pg_temp.mat_as(n int, p_role text) returns jsonb language plpgsql as $f$
begin return jsonb_build_object('r', case when public.materialize_one_request(pg_temp.q(n), p_role) is null then 'null' else 'id' end);
exception when others then return jsonb_build_object('sqlstate', sqlstate, 'msg', sqlerrm); end $f$;
create function pg_temp.audit_role(n int) returns text language sql as $f$
  select string_agg(a.actor_role, ',') from public.guard_request_audit a where a.request_id = pg_temp.q(n) and a.reason like 'materialized%'
$f$;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b8b8b8b8-0000-4000-8000-0000000000a3","role":"authenticated"}', true);
insert into t_gate values ('forge_cron', pg_temp.mat_as(71, 'cron'));
insert into t_gate values ('forge_sup', pg_temp.mat_as(72, 'supervisor'));
insert into t_gate values ('own_filer', pg_temp.mat_as(74, 'cron'));
reset role;
select set_config('request.jwt.claims', '', true);
insert into t_gate values ('system', pg_temp.mat_as(73, 'supervisor'));   -- headless (no claims): the system, whatever the argument says
select is((select reply from t_gate where k = 'forge_cron'), jsonb_build_object('r', 'id'), 'G9 setup: the editor posted request 71 passing p_actor_role cron');
select is(pg_temp.audit_role(71) || '/' || pg_temp.audit_role(72), 'admin/admin', 'G9: an editor passing p_actor_role cron or supervisor gets the DERIVED role admin on the audit row');
select is(pg_temp.audit_role(74), 'supervisor', 'G9: the request''s own filer posting it gets supervisor (derived, the argument cron is ignored)');
select is(pg_temp.audit_role(73), 'cron', 'G9: the system path (no session) still writes cron even when the argument says supervisor');

-- ===== the request re-check (#2131, migration 20261206100000): the single-session paths ==============================================
-- EWT03 itself (the request changed WHILE the call waited for the guard lock) needs two sessions: sql-arms spec
-- 20261206100000-materialize-request-recheck-race. Here: the early plain-read refusals are unchanged, and the new text is in place.
select pg_temp.mk(31, 'on_duty', 'other', 'vacation_leave', -10);
update public.guard_requests set status = 'cancelled' where id = pg_temp.q(31);
select is(pg_temp.mat_msg(31), jsonb_build_object('sqlstate', 'P0001', 'msg', 'Cannot materialize a cancelled request'),
          'recheck: a request that is already cancelled when the call starts keeps the plain refusal (not EWT03)');
select is(pg_temp.st(31), 'on_duty|other|0|cancelled|false|0', 'recheck: ... nothing written');
select ok((select p.prosrc like '%EWT03%' and p.prosrc like '%EWT04%' and p.prosrc like '%lock_not_available%'
             and (length(p.prosrc) - length(replace(p.prosrc, 'FOR UPDATE', ''))) / length('FOR UPDATE') = 2               -- the guard row, and the skip-locked deferral sub-select (R3-B1)
             and (length(p.prosrc) - length(replace(p.prosrc, 'FOR UPDATE SKIP LOCKED', ''))) / length('FOR UPDATE SKIP LOCKED') = 1 -- the deferral DELETE never waits for a row the cron holds
             and (length(p.prosrc) - length(replace(p.prosrc, 'FOR NO KEY UPDATE', ''))) / length('FOR NO KEY UPDATE') = 1 -- the request row: weaker, so child-insert FOR KEY SHARE locks do not block it (R1-F2)
           from pg_proc p where p.oid = to_regprocedure('public.materialize_one_request(uuid, text)')),
          'recheck: materialize_one_request raises EWT03 / EWT04 and takes its row locks in order (the guard FOR UPDATE, the request FOR NO KEY UPDATE) and its deferral DELETE only locks what it can (FOR UPDATE SKIP LOCKED)');
select is((select count(*)::int from pg_proc p join pg_class c on c.oid = to_regclass('public.guard_request_materialize_deferrals')
            where p.oid in (to_regprocedure('public.materialize_one_request(uuid, text)'), to_regprocedure('public.cron_materialize_due_requests(boolean)'))
              and p.proowner = c.relowner), 2,
          'recheck: both DEFINER functions are owned by the owner of the deferral table (R3-F1: they reach it only as its owner)');
select ok((select p.prosrc like '%SQLSTATE ''EWT03''%' and p.prosrc like '%SQLSTATE ''EWT04''%' and p.prosrc like '%lock_not_available%' and p.prosrc like '%deadlock_detected%'
           from pg_proc p where p.oid = to_regprocedure('public.cron_materialize_due_requests(boolean)')),
          'recheck: the cron loop keeps EWT03 / EWT04 / lock timeouts / deadlocks per request');

-- ===== the cron: phase 1, flag false (the old app) ===================================================================================
select pg_temp.mk(11, 'on_duty', 'other', 'transfer', -3, 'closed');   -- the OLDEST request in the window, closed target
select pg_temp.mk(12, 'on_duty', 'other', 'transfer', 0, 'open');       -- open target
select pg_temp.mk(13, 'swap_day_off', 'other', 'swap_day_off', -4);     -- due auto-return
create temp table ph1 as select * from public.cron_materialize_due_requests(false);
create function pg_temp.ev(p_tbl text, n int) returns text language plpgsql as $f$
declare v text;
begin execute format('select coalesce(string_agg(out_event || coalesce(''/'' || out_guard_status, ''''), '','' order by out_event), ''-'') from %I where out_request_id = $1', p_tbl) into v using pg_temp.q(n);
  return v; end $f$;
select is(pg_temp.ev('ph1', 11), '-', 'cron (false): the closed-target transfer is skipped: no event');
select is(pg_temp.st(11), 'on_duty|other|0|approved|false|0', 'cron (false): ... no movement, no breadcrumb, still approved');
select is(pg_temp.ev('ph1', 12), 'materialized', 'cron (false): the open transfer materializes');
select is(pg_temp.st(12), 'on_duty|open|1|approved|true|1', 'cron (false): ... guard moved');
select is(pg_temp.ev('ph1', 13), 'auto_returned', 'cron (false): the due swap-day-off auto-return still runs');
select is((select status from public.employees where id = pg_temp.g(13)), 'on_duty', 'cron (false): ... the guard is back on duty');

-- ===== the cron: phase 2, flag true (the new route): a mixed run =====================================================================
select pg_temp.mk(21, 'on_duty', 'other', 'transfer', -1, 'closed');     -- closed target
select pg_temp.mk(22, 'resigned', 'other', 'transfer', -1, 'open');      -- permanently-out guard
select pg_temp.mk(23, 'on_duty', 'other', 'transfer', -2, 'open');       -- open target
select pg_temp.mk(24, 'swap_day_off', 'other', 'swap_day_off', -4);      -- due auto-return
create temp table ph2 as select * from public.cron_materialize_due_requests(true);
select is(pg_temp.ev('ph2', 11), 'blocked_store_closed', 'cron (true): the closed-target request skipped under false is now reported (the oldest in the window)');
select is(pg_temp.ev('ph2', 21), 'blocked_store_closed', 'cron (true): a closed-target transfer comes back as blocked_store_closed, exactly once');
select is(pg_temp.ev('ph2', 22), 'blocked/resigned', 'cron (true): the permanent-out guard is still the old blocked event with its status');
select is(pg_temp.ev('ph2', 23), 'materialized', 'cron (true): the open transfer materializes in the same run');
select is(pg_temp.ev('ph2', 24), 'auto_returned', 'cron (true): the auto-return still runs in the same run');
select is(pg_temp.st(11), 'on_duty|other|0|approved|false|1', 'cron (true): request 11 stays approved with no movement; one breadcrumb');
select is(pg_temp.st(21), 'on_duty|other|0|approved|false|1', 'cron (true): request 21 stays approved with no movement; one breadcrumb');
select is((select string_agg(a.reason, '|') from public.guard_request_audit a where a.request_id = pg_temp.q(21)),
          'materialization blocked: target store closed (pgTAP RQ Closed, 2026-10-31)', 'cron (true): the breadcrumb names the store and its end date');
select is((select string_agg(a.reason, '|') from public.guard_request_audit a where a.request_id = pg_temp.q(22)),
          'materialization blocked: guard record is resigned (permanently out)', 'cron (true): the permanent-out breadcrumb is unchanged');
select is(pg_temp.st(22), 'resigned|other|0|approved|false|1', 'cron (true): the permanent-out guard is untouched');
select is(pg_temp.st(23), 'on_duty|open|1|approved|true|1', 'cron (true): request 23 materialized');
select is((select status from public.employees where id = pg_temp.g(24)), 'on_duty', 'cron (true): the second auto-return is done');

-- ===== the cron: phase 3, a second true run emits nothing for the same requests ======================================================
create temp table ph3 as select * from public.cron_materialize_due_requests(true);
select is((select count(*)::int from ph3 where out_request_id in (select pg_temp.q(n) from generate_series(11, 24) n)), 0,
          'cron (true), second run: no duplicate blocked / blocked_store_closed / materialized / auto_returned for any of them');
select is((select count(*)::int from public.guard_request_audit a where a.request_id in (pg_temp.q(11), pg_temp.q(21), pg_temp.q(22)) and a.reason like 'materialization blocked:%'), 3,
          'cron (true), second run: still exactly one breadcrumb per blocked request');
select lives_ok($$select count(*) from public.cron_materialize_due_requests()$$, 'cron: the argument-less call (the old app) resolves to the default and runs');

-- ===== deferred requests stay eligible after the 3-day window (R1-B2) ===============================================================
-- A request deferred (busy store / lock) leaves ONE 'materialization deferred:' breadcrumb, which keeps it selectable once start_date is older
-- than the window. The deferral itself needs a held lock (sql-arms spec 20261206100000-materialize-request-recheck-race, arm F); here the
-- breadcrumb is written by hand and the selection is shown for every path. All four requests start 10 days back, outside the window.
select ok((select p.prosrc like '%materialization deferred: record busy or request changed (SQLSTATE %s)%' and p.prosrc like '%a.reason LIKE ''materialization deferred:%''%'
                  and p.prosrc like '%guard_request_materialize_deferrals%' and p.prosrc not like '%dq.reason%'
           from pg_proc p where p.oid = to_regprocedure('public.cron_materialize_due_requests(boolean)')),
          'deferred: the cron body writes the deferral row and the once-only informational breadcrumb, and no longer selects on the audit table');
-- a deferral row as the DEFINER handler leaves it (this session is the privileged owner, like that function)
create function pg_temp.defer(n int) returns void language sql as $f$
  insert into public.guard_request_materialize_deferrals (request_id, last_sqlstate, approved_at)
  select r.id, 'EWT04', r.approved_at from public.guard_requests r where r.id = pg_temp.q(n) $f$;   -- the handler stamps the approval the request was selected with
select pg_temp.mk(41, 'on_duty', 'other', 'transfer', -10, 'open');      -- deferred, store free again
select pg_temp.mk(42, 'on_duty', 'other', 'transfer', -10, 'open');      -- same, but never deferred: stays out of the window
select pg_temp.mk(43, 'resigned', 'other', 'transfer', -10, 'open');     -- deferred, then the guard became permanently out
select pg_temp.mk(44, 'on_duty', 'other', 'transfer', -10, 'closed');    -- deferred, then the target store closed
select pg_temp.defer(41); select pg_temp.defer(43); select pg_temp.defer(44);
create temp table ph4 as select * from public.cron_materialize_due_requests(true);
select is(pg_temp.ev('ph4', 41), 'materialized', 'deferred: an old request with a deferral row materializes once the store is free');
select is(pg_temp.st(41), 'on_duty|open|1|approved|true|1', 'deferred: ... guard moved; the materialize audit row (the deferral row is not an audit row)');
select is(pg_temp.ev('ph4', 42), '-', 'deferred: the same old request WITHOUT a deferral row is still left alone (the window is unchanged)');
select is(pg_temp.st(42), 'on_duty|other|0|approved|false|0', 'deferred: ... nothing written');
select is(pg_temp.ev('ph4', 43), 'blocked/resigned', 'deferred: a deferred request whose guard became permanently out still gets its blocked event');
select is(pg_temp.ev('ph4', 44), 'blocked_store_closed', 'deferred: a deferred request whose target store closed still gets its blocked_store_closed event');
select is((select count(*)::int from public.guard_request_audit a where a.request_id in (pg_temp.q(43), pg_temp.q(44)) and a.reason like 'materialization blocked:%'), 2,
          'deferred: ... one blocked breadcrumb each; the deferred prefix never matches the blocked checks');
create temp table ph5 as select * from public.cron_materialize_due_requests(true);
select is((select count(*)::int from ph5 where out_request_id in (select pg_temp.q(n) from generate_series(41, 44) n)), 0,
          'deferred, second run: nothing more for any of them (materialized, blocked once, no repeat events)');

-- ===== the deferral table: closed to every client role, proven under the real roles ==================================================
create function pg_temp.try(p_sql text) returns text language plpgsql as $f$   -- a statement's SQLSTATE, or 'ok'
begin execute p_sql; return 'ok'; exception when others then return sqlstate; end $f$;
create function pg_temp.denied() returns text language sql as $f$   -- the four verbs against the deferral table, as the current role
  select pg_temp.try('select count(*) from public.guard_request_materialize_deferrals') || ','
      || pg_temp.try(format('insert into public.guard_request_materialize_deferrals (request_id, last_sqlstate) values (%L, ''EWT04'')', pg_temp.q(42))) || ','
      || pg_temp.try('update public.guard_request_materialize_deferrals set defer_count = 9') || ','
      || pg_temp.try('delete from public.guard_request_materialize_deferrals')
$f$;
create temp table t_deny(k text primary key, reply text);
grant all on t_deny to authenticated, anon, service_role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b8b8b8b8-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into t_deny values ('authenticated', pg_temp.denied());
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
insert into t_deny values ('anon', pg_temp.denied());
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into t_deny values ('service_role', pg_temp.denied());
reset role;
select set_config('request.jwt.claims', '', true);
select is((select reply from t_deny where k = 'authenticated'), '42501,42501,42501,42501', 'deferrals table: authenticated cannot SELECT, INSERT, UPDATE or DELETE (permission denied)');
select is((select reply from t_deny where k = 'anon'), '42501,42501,42501,42501', 'deferrals table: anon cannot SELECT, INSERT, UPDATE or DELETE (permission denied)');
select is((select reply from t_deny where k = 'service_role'), '42501,42501,42501,42501', 'deferrals table: service_role holds no direct grant either (only the DEFINER functions touch it)');
select ok((select c.relrowsecurity from pg_class c where c.oid = to_regclass('public.guard_request_materialize_deferrals')), 'deferrals table: RLS is enabled');
select is((select count(*)::int from pg_policy p where p.polrelid = to_regclass('public.guard_request_materialize_deferrals')), 0, 'deferrals table: no policy');
select ok(not has_table_privilege('anon', 'public.guard_request_materialize_deferrals', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          and not has_table_privilege('authenticated', 'public.guard_request_materialize_deferrals', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          and not has_table_privilege('service_role', 'public.guard_request_materialize_deferrals', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),
          'deferrals table: no table privilege for anon, authenticated or service_role');
select is((select count(*)::int from pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
            where c.oid = to_regclass('public.guard_request_materialize_deferrals') and a.grantee <> c.relowner), 0,
          'deferrals table: the ACL names nobody but the owner (no PUBLIC entry either)');

-- ===== trust: a user-planted audit row does not make an old request eligible =========================================================
-- guard_request_audit used to let any ACTIVE user insert any row ("authenticated_insert"); since 20261208100000 the policy "actor_scoped_insert"
-- refuses the reserved 'materialization ...' wording for every session role (proof: rls_guard_request_audit_insert.test.sql). A 'materialization
-- deferred:' row planted as the real role is therefore refused. A HISTORICAL planted row (written before the policy was tightened) can still
-- exist in prod, so it is seeded below as the privileged connection (fixture setup) and must buy nothing: the request is 10 days old, outside
-- the window, with no deferral row.
select pg_temp.mk(58, 'on_duty', 'other', 'transfer', -10, 'open');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b8b8b8b8-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok(
  format($q$ insert into public.guard_request_audit (request_id, from_status, to_status, actor_id, actor_role, reason)
            values (%L, 'approved', 'approved', 'b8b8b8b8-0000-4000-8000-0000000000a1', 'admin', 'materialization deferred: record busy (SQLSTATE EWT04)') $q$, pg_temp.q(58)),
  '42501', null, 'trust: an active authenticated user can NO LONGER plant a deferred audit row (the hole is closed)');
reset role;
select set_config('request.jwt.claims', '', true);
insert into public.guard_request_audit (request_id, from_status, to_status, actor_id, actor_role, reason)
values (pg_temp.q(58), 'approved', 'approved', 'b8b8b8b8-0000-4000-8000-0000000000a1', 'admin', 'materialization deferred: record busy (SQLSTATE EWT04)');
select is((select count(*)::int from public.guard_request_audit a where a.request_id = pg_temp.q(58) and a.reason like 'materialization deferred:%'), 1,
          'trust: a historical planted row (seeded as the privileged connection) exists (the premise)');
create temp table ph6 as select * from public.cron_materialize_due_requests(true);
select is(pg_temp.ev('ph6', 58), '-', 'trust: ... and it does NOT make the old approved request eligible (no event)');
select is(pg_temp.st(58), 'on_duty|other|0|approved|false|1', 'trust: ... nothing was filed; only the planted row exists');

-- ===== deferred requests past the window apply only while their period is not over (R2-B1) ===========================================
-- All start more than 3 days back and carry a deferral row; the target store is free. Bounds: swap day-off start >= today-4, consecutive
-- day-off start >= today-5 (the first day of their auto-return windows), vacation leave end_date >= today, transfers always.
select pg_temp.mk(51, 'on_duty', 'other', 'swap_day_off', -5);                 -- one day past: expired
select pg_temp.mk(52, 'on_duty', 'other', 'swap_day_off', -4);                 -- oldest applicable day: applied, auto-returned this run
select pg_temp.mk(53, 'on_duty', 'other', 'vacation_leave', -10);              -- end_date = start + 1 = 9 days ago: the leave is over, expired
select pg_temp.mk(54, 'on_duty', 'other', 'vacation_leave', -10);
update public.guard_requests set end_date = pg_temp.today() where id = pg_temp.q(54);   -- last day is today: applied
select pg_temp.mk(55, 'on_duty', 'other', 'transfer', -10, 'open');            -- never expires
select pg_temp.mk(56, 'on_duty', 'other', 'consecutive_day_off', -6);          -- one day past: expired
select pg_temp.mk(57, 'on_duty', 'other', 'consecutive_day_off', -5);          -- oldest applicable day: applied, auto-returned this run
select pg_temp.defer(n) from generate_series(51, 57) n;
create temp table ph7 as select * from public.cron_materialize_due_requests(true);
select is(pg_temp.ev('ph7', 51), '-', 'expiry: a deferred swap day-off at today-5 is NOT applied (no event)');
select is(pg_temp.st(51), 'on_duty|other|0|approved|false|1', 'expiry: ... guard untouched, no movement, ONE audit row');
select is((select a.reason from public.guard_request_audit a where a.request_id = pg_temp.q(51)), 'materialization expired: period over while deferred',
          'expiry: ... the row is the constant expired breadcrumb');
select is((select count(*)::int from public.guard_request_materialize_deferrals where request_id = pg_temp.q(51)), 0, 'expiry: ... and its deferral row is deleted');
select is(pg_temp.ev('ph7', 52), 'auto_returned,materialized', 'expiry: a deferred swap day-off at today-4 is applied and auto-returned in the same run');
select is(pg_temp.st(52), 'on_duty|other|1|approved|true|1', 'expiry: ... back on duty, one movement');
select is(pg_temp.ev('ph7', 53), '-', 'expiry: a deferred vacation leave whose end_date has passed is NOT applied');
select is(pg_temp.st(53), 'on_duty|other|0|approved|false|1', 'expiry: ... guard untouched, ONE audit row (the expired breadcrumb)');
select is(pg_temp.ev('ph7', 54), 'materialized', 'expiry: a deferred vacation leave ending today IS applied');
select is(pg_temp.st(54), 'on_vacation_leave|other|1|approved|true|1', 'expiry: ... guard on leave, one movement');
select is(pg_temp.ev('ph7', 55), 'materialized', 'expiry: a deferred transfer is applied past the window');
select is(pg_temp.st(55), 'on_duty|open|1|approved|true|1', 'expiry: ... guard moved');
select is(pg_temp.ev('ph7', 56), '-', 'expiry: a deferred consecutive day-off at today-6 is NOT applied');
select is(pg_temp.st(56), 'on_duty|other|0|approved|false|1', 'expiry: ... guard untouched, ONE audit row');
select is(pg_temp.ev('ph7', 57), 'auto_returned,materialized', 'expiry: a deferred consecutive day-off at today-5 is applied and auto-returned in the same run');
select is(pg_temp.st(57), 'on_duty|other|1|approved|true|1', 'expiry: ... back on duty, one movement');
select is((select count(*)::int from public.guard_request_materialize_deferrals where request_id in (select pg_temp.q(n) from generate_series(51, 57) n)), 0,
          'deferral rows: deleted on success (52, 54, 55, 57) and on expiry (51, 53, 56)');
create temp table ph8 as select * from public.cron_materialize_due_requests(true);
select is((select count(*)::int from ph8 where out_request_id in (select pg_temp.q(n) from generate_series(51, 58) n)), 0, 'expiry, second run: no event for any of them');
select is((select count(*)::int from public.guard_request_audit a where a.request_id in (select pg_temp.q(n) from generate_series(51, 57) n) and a.reason like 'materialization expired:%'), 3,
          'expiry, second run: still exactly one expired breadcrumb for each of the three expired requests');

-- ===== housekeeping: stale rows and cascade ==========================================================================================
select pg_temp.mk(59, 'on_duty', 'other', 'vacation_leave', -10);
select pg_temp.defer(59);
update public.guard_requests set status = 'cancelled' where id = pg_temp.q(59);
create temp table ph9 as select * from public.cron_materialize_due_requests(true);
select is((select count(*)::int from public.guard_request_materialize_deferrals where request_id = pg_temp.q(59)), 0,
          'housekeeping: the deferral row of a request that is no longer approved is dropped by the next run');
select pg_temp.mk(60, 'on_duty', 'other', 'vacation_leave', -10);
select pg_temp.defer(60);
delete from public.guard_requests where id = pg_temp.q(60);
select is((select count(*)::int from public.guard_request_materialize_deferrals where request_id = pg_temp.q(60)), 0, 'housekeeping: deleting the request cascades to its deferral row');

-- the DEFINER path as service_role (the real caller): reads and cleans the table although the role holds no grant on it
select pg_temp.mk(61, 'on_duty', 'other', 'swap_day_off', -5);
select pg_temp.defer(61);
create temp table t_svc(reply text);
grant all on t_svc to service_role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into t_svc select pg_temp.try('select count(*) from public.cron_materialize_due_requests(true)');
reset role;
select set_config('request.jwt.claims', '', true);
select is((select reply from t_svc), 'ok', 'owner path: service_role can run the cron (the DEFINER function reads and writes the deferral table)');
select is((select count(*)::int from public.guard_request_materialize_deferrals where request_id = pg_temp.q(61)), 0, 'owner path: ... and it expired the stale swap day-off through the table');

select * from finish();
rollback;
