-- Proof for the atomic Guard Request revert (issue #1778, PR 3a, review item R1-B1; migration 20261111210000_gm_closed_store_conflict.sql),
-- executed as the REAL session roles (`set local role` + request.jwt.claims) on the replayed schema. Run by `supabase test db`.
--
-- #2900 PR 4 (conversion rule): the restore is now exercised through public.gm_revert_request_bound(p_request_id, p_from_status, p_update, p_audit,
-- p_unassign_if_store_closed, p_licence_override_reason, p_expected_movement_id) RETURNS jsonb, SECURITY DEFINER: guard, store, actor and role are derived. Outcomes below are unchanged.
-- The old gm_revert_request_restoring_guard (SECURITY INVOKER) is revoked from authenticated by 20270128140200 (checked in the shape block). ONE transaction: the guard restore
-- (gm_restore_guard_after_request_revert) and the request's guarded status UPDATE + guard_request_audit row commit together or not at all.
--   - restored / guard_out reply  -> the request change is committed (guard_out leaves the guard alone)
--   - store_closed refusal        -> NOTHING written: the request keeps its status, so the admin can retry with the confirm
--   - request no longer in p_from_status -> {status:'conflict', reason:'request_state'} and the guard restore is rolled back
--   - a non-reverting edge or a column outside the allowlist -> 22023 before any write
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(77);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('a8a8a8a8-0000-4000-8000-0000000000a1', 'pgtap-rrg-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a8a8a8a8-0000-4000-8000-0000000000b1', 'pgtap-rrg-guard@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a8a8a8a8-0000-4000-8000-0000000000c1', 'pgtap-rrg-super@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active' where id = 'a8a8a8a8-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['guard'],      status = 'active' where id = 'a8a8a8a8-0000-4000-8000-0000000000b1';
update public.profiles set roles = array['supervisor'], status = 'active' where id = 'a8a8a8a8-0000-4000-8000-0000000000c1';
insert into auth.users (id, email, aud, role) values
  ('a8a8a8a8-0000-4000-8000-0000000000d1', 'pgtap-rrg-ro@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a8a8a8a8-0000-4000-8000-0000000000e1', 'pgtap-rrg-supcls@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], admin_classifications = array[]::text[], status = 'active' where id = 'a8a8a8a8-0000-4000-8000-0000000000d1';      -- admin tier, NO Deployment classification
update public.profiles set roles = array['supervisor'], admin_classifications = array['deployment'], status = 'active' where id = 'a8a8a8a8-0000-4000-8000-0000000000e1';  -- F1: leftover classification, not admin tier

insert into public.clients (id, name) values ('c8c8c8c8-0000-4000-8000-000000000001', 'pgTAP RRG Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d8d8d8d8-0000-4000-8000-000000000001', 'pgTAP RRG Host', 'NCR', 'Pgtap City', 'c8c8c8c8-0000-4000-8000-000000000001', '2025-01-01'),
  ('d8d8d8d8-0000-4000-8000-000000000002', 'pgTAP RRG Home', 'NCR', 'Pgtap City', 'c8c8c8c8-0000-4000-8000-000000000001', '2025-01-01');
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date)
values ('d8d8d8d8-0000-4000-8000-000000000003', 'pgTAP RRG Closed', 'NCR', 'Pgtap City', 'c8c8c8c8-0000-4000-8000-000000000001',
        '2025-01-01', 'terminated', '2026-10-31');

create function pg_temp.g(n int) returns uuid language sql immutable as $f$ select ('e8e8e8e8-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.q(n int) returns uuid language sql immutable as $f$ select ('f8f8f8f8-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.sid(p text) returns uuid language sql immutable as $f$
  select case p when 'host' then 'd8d8d8d8-0000-4000-8000-000000000001'::uuid when 'home' then 'd8d8d8d8-0000-4000-8000-000000000002'::uuid
                when 'closed' then 'd8d8d8d8-0000-4000-8000-000000000003'::uuid end
$f$;
create function pg_temp.mk(n int, p_status text, p_store text, p_req_status text, p_type text default 'transfer', p_req_store text default 'home')
returns void language plpgsql as $f$
begin
  insert into public.employees (id, employee_type, status, detachment_id) values (pg_temp.g(n), 'guard', p_status, pg_temp.sid(p_store));
  -- #2647 PR B R2-B2: the restore RPC only restores a request that links the movement it posted (the app takes this path for no other), so every fixture links one
  insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, applied_to_status, prior_status)
  values (('b8b8b8b8-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, pg_temp.g(n), pg_temp.sid('host'), 'assignment_order', '2026-11-01', 'acknowledged', 'a8a8a8a8-0000-4000-8000-0000000000a1', true, 'on_duty');
  insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted, materialized_movement_id)
  values (pg_temp.q(n), p_type, p_req_status, pg_temp.g(n), 'a8a8a8a8-0000-4000-8000-0000000000c1', pg_temp.sid(p_req_store), '2026-11-01',
          case when p_type = 'transfer' then null else '2026-11-02'::date end, '2026-10-30', ('b8b8b8b8-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid);
  -- link evidence (3.6): the owner-only posting row the materializer writes; the cases below drop it to test the fingerprint and adjudication legs
  insert into public.guard_request_postings (request_id, movement_id, employee_id, request_type, start_date)
  values (pg_temp.q(n), ('b8b8b8b8-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, pg_temp.g(n), p_type, '2026-11-01');
end $f$;
-- the update jsonb transitionStatus builds for a cancel / an undo-approval
create function pg_temp.upd_cancel() returns jsonb language sql as $f$
  select jsonb_build_object('status', 'cancelled', 'cancelled_at', now()) $f$;   -- cancelled_by / cancelled_actor_role are derived now (a sent key is 22023)
create function pg_temp.upd_undo() returns jsonb language sql as $f$
  select jsonb_build_object('status', 'pending', 'approved_at', null, 'approved_by', null) $f$;
create function pg_temp.aud(p_to text) returns jsonb language sql as $f$
  select jsonb_build_object('reason', 'pgtap') $f$;   -- actor and role are derived
-- the RPC, wrapped so a raise shows as a value ({"sqlstate": ...}) and rolls back its own writes
create function pg_temp.rv(n int, p_from text, p_upd jsonb, p_det text, p_given boolean, p_flag boolean default false) returns jsonb language plpgsql as $f$
begin
  -- p_det / p_given are ignored: the store is derived from the request (transfer only)
  return public.gm_revert_request_bound(pg_temp.q(n), p_from, p_upd, pg_temp.aud(null), p_flag, p_expected_movement_id => ('b8b8b8b8-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, p_expected_restore_det => (select case when r2.request_type = 'transfer' then r2.detachment_id end from public.guard_requests r2 where r2.id = pg_temp.q(n)));
exception when others then
  return jsonb_build_object('sqlstate', sqlstate);
end $f$;
create function pg_temp.st(n int) returns text language sql as $f$   -- 'guard status|store label'
  select e.status || '|' || coalesce(case e.detachment_id when 'd8d8d8d8-0000-4000-8000-000000000001' then 'host'
                                                          when 'd8d8d8d8-0000-4000-8000-000000000002' then 'home'
                                                          when 'd8d8d8d8-0000-4000-8000-000000000003' then 'closed' end, '-')
    from public.employees e where e.id = pg_temp.g(n)
$f$;
create function pg_temp.rq(n int) returns text language sql as $f$   -- 'request status|cancelled_actor_role|approved_by set?|audit rows'
  select r.status || '|' || coalesce(r.cancelled_actor_role, '-') || '|' || (r.approved_by is not null)::text || '|'
         || (select count(*) from public.guard_request_audit a where a.request_id = r.id)::text
    from public.guard_requests r where r.id = pg_temp.q(n)
$f$;
create function pg_temp.as_user(p_sub text) returns void language sql as $f$
  select set_config('request.jwt.claims', '{"sub":"' || p_sub || '","role":"authenticated"}', true)
$f$;
create temp table t_r(k text primary key, reply jsonb);
create temp table t_s0(k text primary key, v text);
grant all on t_s0 to authenticated;
create function pg_temp.sqlstate_of(q text) returns jsonb language plpgsql as $f$ begin execute q; return jsonb_build_object('sqlstate', 'ok'); exception when others then return jsonb_build_object('sqlstate', sqlstate); end $f$;
grant all on t_r to authenticated;

-- ===== shape and grants ====================================================================================================
select has_function('public', 'gm_revert_request_bound', array['uuid', 'text', 'jsonb', 'jsonb', 'boolean', 'text', 'uuid', 'uuid'], 'the entry point exists');
select is((select prosecdef from pg_proc where oid = to_regprocedure('public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid)')), true, 'it is SECURITY DEFINER (derives everything, no caller RLS)');
select ok((select 'search_path=""' = any (p.proconfig) and 'lock_timeout=5s' = any (p.proconfig) from pg_proc p where p.oid = to_regprocedure('public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid)')),
          'proconfig pins search_path = empty and lock_timeout = 5s (h33)');
select is(has_function_privilege('anon', to_regprocedure('public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid)'), 'EXECUTE'), false, 'anon cannot execute');
select is(has_function_privilege('authenticated', to_regprocedure('public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid)'), 'EXECUTE'), true, 'authenticated can execute');
select is(has_function_privilege('service_role', to_regprocedure('public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid)'), 'EXECUTE'), false, 'service_role cannot (a no-subject caller never passes _gm_require)');
select is((select count(*)::int from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
            where p.oid = to_regprocedure('public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid)') and a.grantee = 0), 0, 'PUBLIC has no EXECUTE');
-- file B: the old INVOKER restore (trusts the caller's guard / store / actor JSON) is closed to sessions, service_role keeps it
select is(has_function_privilege('authenticated', to_regprocedure('public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean, text, uuid)'), 'EXECUTE'), false, 'file B: the old restore is closed to authenticated (G4)');
select is(has_function_privilege('service_role', to_regprocedure('public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean, text, uuid)'), 'EXECUTE'), true, 'file B: service_role keeps the old restore');

-- ===== fixtures per case ===================================================================================================
select pg_temp.mk(1, 'on_sick_leave', 'host', 'approved');                       -- cancel, home open: both commit
select pg_temp.mk(2, 'on_sick_leave', 'host', 'approved', 'transfer', 'closed'); -- cancel, home CLOSED (the race): refused, request untouched
select pg_temp.mk(3, 'on_sick_leave', 'host', 'approved', 'transfer', 'closed'); -- same + confirm: restored without a store, cancel commits
select pg_temp.mk(4, 'on_sick_leave', 'host', 'approved', 'transfer', 'closed'); -- undo-approval, home CLOSED: refused, request stays approved
select pg_temp.mk(5, 'on_sick_leave', 'host', 'approved');                       -- undo-approval, home open: pending, approval fields wiped
update public.guard_requests set approved_by = 'a8a8a8a8-0000-4000-8000-0000000000a1', approved_at = now() where id in (pg_temp.q(5));
select pg_temp.mk(6, 'on_sick_leave', 'host', 'cancelled');                      -- request ALREADY cancelled meanwhile: request_state, restore rolled back
select pg_temp.mk(7, 'resigned', null, 'approved');                              -- guard resigned meanwhile: request change commits, guard untouched
select pg_temp.mk(8, 'on_sick_leave', 'host', 'pending');                        -- bad edge pending -> approved
select pg_temp.mk(9, 'on_sick_leave', 'host', 'approved');                       -- unknown column
select pg_temp.mk(10, 'on_sick_leave', 'host', 'approved');                      -- denied roles
select pg_temp.mk(11, 'on_sick_leave', 'closed', 'flagged', 'vacation_leave');   -- non-transfer, guard already sitting on the closed store: status only
select pg_temp.mk(12, 'on_sick_leave', 'host', 'approved');                      -- R2-F4: the restore answers SQL NULL (test double)
select pg_temp.mk(13, 'on_sick_leave', 'host', 'approved');                      -- R2-F4: the restore answers a reply with no status (test double)

-- ===== admin ===============================================================================================================
set local role authenticated;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1');
insert into t_r values
  ('cancel_ok',  pg_temp.rv(1, 'approved', pg_temp.upd_cancel(), 'home', true)),
  ('cancel_cl',  pg_temp.rv(2, 'approved', pg_temp.upd_cancel(), 'closed', true)),
  ('cancel_cf',  pg_temp.rv(3, 'approved', pg_temp.upd_cancel(), 'closed', true, true)),
  ('undo_cl',    pg_temp.rv(4, 'approved', pg_temp.upd_undo(), 'closed', true)),
  ('undo_ok',    pg_temp.rv(5, 'approved', pg_temp.upd_undo(), 'home', true)),
  ('stale',      pg_temp.rv(6, 'approved', pg_temp.upd_cancel(), 'home', true)),
  ('out',        pg_temp.rv(7, 'approved', pg_temp.upd_cancel(), 'home', true)),
  ('edge',       pg_temp.rv(8, 'pending', jsonb_build_object('status', 'approved'), 'home', true)),
  ('col',        pg_temp.rv(9, 'approved', pg_temp.upd_cancel() || '{"admin_note":"x"}'::jsonb, 'home', true)),
  ('flagged',    pg_temp.rv(11, 'flagged', pg_temp.upd_cancel(), null, false));
reset role;

-- (every fixture request links the movement it posted since #2647 PR B R2, so a restore also reports the movement it deleted)
select is((select reply from t_r where k = 'cancel_ok'), '{"status":"restored","restored_status":"on_duty","movement_deleted":"b8b8b8b8-0000-4000-8000-000000000001"}'::jsonb, 'cancel, open home store: restored');
select is(pg_temp.st(1) || ' / ' || pg_temp.rq(1), 'on_duty|home / cancelled|admin|false|1',
          'cancel commits the guard AND the request together (cancelled_actor_role written, one audit row)');
select is((select to_status || ':' || from_status || ':' || actor_role || ':' || reason from public.guard_request_audit where request_id = pg_temp.q(1)),
          'cancelled:approved:admin:pgtap', 'the audit row carries from / to / actor role / reason');

select is((select reply->>'reason' from t_r where k = 'cancel_cl'), 'store_closed', 'cancel whose home store closed: refused with store_closed');
select is(pg_temp.st(2) || ' / ' || pg_temp.rq(2), 'on_sick_leave|host / approved|-|false|0',
          'closed-store refusal writes NOTHING: the request is still approved (retryable), the guard untouched, no audit row');
select is((select reply from t_r where k = 'cancel_cf'),
          jsonb_build_object('status', 'restored', 'restored_status', 'on_duty', 'movement_deleted', 'b8b8b8b8-0000-4000-8000-000000000003'::uuid, 'store_closed_unassigned', 'd8d8d8d8-0000-4000-8000-000000000003'::uuid),
          'confirmed cancel onto a closed home store: restored, naming the store it unassigned from');
select is(pg_temp.st(3) || ' / ' || pg_temp.rq(3), 'on_duty|- / cancelled|admin|false|1', 'confirmed cancel: guard on_duty with no store AND the request cancelled');

select is((select reply->>'reason' from t_r where k = 'undo_cl'), 'store_closed', 'undo-approval whose home store closed: refused');
select is(pg_temp.st(4) || ' / ' || pg_temp.rq(4), 'on_sick_leave|host / approved|-|false|0', 'undo refusal: the request is still approved, nothing written');
select is((select reply from t_r where k = 'undo_ok'), '{"status":"restored","restored_status":"on_duty","movement_deleted":"b8b8b8b8-0000-4000-8000-000000000005"}'::jsonb, 'undo-approval, open home store: restored');
select is(pg_temp.st(5) || ' / ' || pg_temp.rq(5), 'on_duty|home / pending|-|false|1',
          'undo commits both: request pending with approved_by wiped (JSON null written), guard restored, one audit row');

select is((select reply from t_r where k = 'stale'), '{"status":"conflict","reason":"request_state"}'::jsonb,
          'a request that is no longer in the expected status: conflict request_state');
select is(pg_temp.st(6) || ' / ' || pg_temp.rq(6), 'on_sick_leave|host / cancelled|-|false|0',
          'request_state conflict: the guard restore was ROLLED BACK (still on leave at the host), no audit row');

select is((select reply from t_r where k = 'out'), jsonb_build_object('status', 'guard_out', 'current_status', 'resigned'),
          'guard permanently out: reply guard_out');
select is(pg_temp.st(7) || ' / ' || pg_temp.rq(7), 'resigned|- / cancelled|admin|false|1',
          'guard_out: the request cancel still commits, the resigned guard is NOT revived');

select is((select reply from t_r where k = 'edge'), '{"sqlstate":"22023"}'::jsonb, 'a non-reverting edge (pending -> approved) is refused with 22023');
select is(pg_temp.st(8) || ' / ' || pg_temp.rq(8), 'on_sick_leave|host / pending|-|false|0', 'bad edge: nothing written');
select is((select reply from t_r where k = 'col'), '{"sqlstate":"22023"}'::jsonb, 'a column outside the allowlist (admin_note) is refused with 22023');
select is(pg_temp.st(9) || ' / ' || pg_temp.rq(9), 'on_sick_leave|host / approved|-|false|0', 'unknown column: nothing written');
select is((select reply from t_r where k = 'flagged'), '{"status":"restored","restored_status":"on_duty","movement_deleted":"b8b8b8b8-0000-4000-8000-000000000011"}'::jsonb,
          'flagged -> cancelled of a non-transfer request: restored (status only), the guard keeps the store it already sat on');
select is(pg_temp.st(11) || ' / ' || pg_temp.rq(11), 'on_duty|closed / cancelled|admin|false|1', 'non-transfer: store kept (not "newly"), request cancelled');

-- ===== denied roles: nothing written =======================================================================================
set local role authenticated;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000c1');
insert into t_r values ('sup', pg_temp.rv(10, 'approved', pg_temp.upd_cancel(), 'home', true));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000b1');
insert into t_r values ('guard', pg_temp.rv(10, 'approved', pg_temp.upd_cancel(), 'home', true));
reset role;
-- #2900 PR 0: the Deployment-edit gate (first statement, 42501) now refuses them before the guard row lock is reached; the nothing-written check below is unchanged.
select is((select reply from t_r where k = 'sup'), '{"sqlstate":"42501"}'::jsonb, 'supervisor: refused by the Deployment-edit gate (42501)');
select is((select reply from t_r where k = 'guard'), '{"sqlstate":"42501"}'::jsonb, 'guard-role user: refused by the Deployment-edit gate (42501)');
select is(pg_temp.st(10) || ' / ' || pg_temp.rq(10), 'on_sick_leave|host / approved|-|false|0', 'denied roles: nothing written');

-- ===== #2900 PR 4: derived arguments, rights, link evidence, audit actor =====================================================
select pg_temp.mk(14, 'on_sick_leave', 'host', 'approved');                                   -- forged keys
select pg_temp.mk(15, 'on_sick_leave', 'host', 'approved');                                   -- rights
select pg_temp.mk(16, 'on_sick_leave', 'host', 'approved');                                   -- link to ANOTHER movement of the SAME guard
select pg_temp.mk(17, 'on_sick_leave', 'host', 'approved');                                   -- unique fingerprint link
select pg_temp.mk(18, 'on_sick_leave', 'host', 'approved');                                   -- two movements fit the fingerprint
select pg_temp.mk(19, 'on_sick_leave', 'host', 'approved');                                   -- adjudicated link
select pg_temp.mk(20, 'on_sick_leave', 'host', 'approved');                                   -- admin-tier FILER cancels their own request
select pg_temp.mk(21, 'on_sick_leave', 'host', 'approved');                                   -- session cannot rewrite the link
select pg_temp.mk(22, 'on_sick_leave', 'host', 'approved');                                   -- claims with no subject
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, applied_to_status, prior_status)
values ('b8b8b8b8-0000-4000-8000-000000009916', pg_temp.g(16), pg_temp.sid('host'), 'on_sick_leave', '2026-11-05', 'acknowledged', 'a8a8a8a8-0000-4000-8000-0000000000a1', true, 'on_duty'),
       ('b8b8b8b8-0000-4000-8000-000000009918', pg_temp.g(18), pg_temp.sid('host'), 'assignment_order', '2026-11-01', 'acknowledged', 'a8a8a8a8-0000-4000-8000-0000000000a1', true, 'on_duty');
delete from public.guard_request_postings where request_id in (pg_temp.q(16), pg_temp.q(17), pg_temp.q(18), pg_temp.q(19));
update public.guard_requests set materialized_movement_id = 'b8b8b8b8-0000-4000-8000-000000009916' where id = pg_temp.q(16);   -- the wrong link (fails the fingerprint: another type and date)
update public.guard_requests set admin_assigned_detachment_id = pg_temp.sid('host') where id in (pg_temp.q(17), pg_temp.q(18));  -- the store the movement was written at
update public.guard_requests set admin_assigned_detachment_id = pg_temp.sid('home') where id = pg_temp.q(19);                    -- fingerprint fails, only the adjudication proves it
insert into public.gm_link_adjudications (request_id, movement_id, adjudicated_by, note) values (pg_temp.q(19), 'b8b8b8b8-0000-4000-8000-000000000019', 'a8a8a8a8-0000-4000-8000-0000000000c1', 'pgtap');
update public.guard_requests set filing_supervisor_id = 'a8a8a8a8-0000-4000-8000-0000000000a1' where id = pg_temp.q(20);
create function pg_temp.rb(n int, p_upd jsonb, p_aud jsonb) returns jsonb language plpgsql as $f$
begin
  return public.gm_revert_request_bound(pg_temp.q(n), 'approved', p_upd, p_aud, false, p_expected_movement_id => (select r.materialized_movement_id from public.guard_requests r where r.id = pg_temp.q(n)), p_expected_restore_det => (select case when r2.request_type = 'transfer' then r2.detachment_id end from public.guard_requests r2 where r2.id = pg_temp.q(n)));
exception when others then return jsonb_build_object('sqlstate', sqlstate, 'msg', sqlerrm);
end $f$;
create function pg_temp.snap(n int) returns text language sql as $f$
  select pg_temp.st(n) || ' / ' || pg_temp.rq(n) || ' / mv ' || (select count(*) from public.guard_movement_reports m where m.guard_id = pg_temp.g(n))::text
         || ' / link ' || (select (r.materialized_movement_id is not null)::text from public.guard_requests r where r.id = pg_temp.q(n)) $f$;
insert into t_s0 select 'b' || n, pg_temp.snap(n) from generate_series(14, 22) n;
set local role authenticated;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1');
insert into t_r values
  ('k_guard',   pg_temp.rb(14, pg_temp.upd_cancel() || '{"subject_guard_id":"e8e8e8e8-0000-4000-8000-000000000001"}', pg_temp.aud(null))),
  ('k_store',   pg_temp.rb(14, pg_temp.upd_cancel() || '{"detachment_id":"d8d8d8d8-0000-4000-8000-000000000001"}', pg_temp.aud(null))),
  ('k_actor',   pg_temp.rb(14, pg_temp.upd_cancel() || '{"cancelled_by":"a8a8a8a8-0000-4000-8000-0000000000c1"}', pg_temp.aud(null))),
  ('k_role',    pg_temp.rb(14, pg_temp.upd_cancel() || '{"cancelled_actor_role":"supervisor"}', pg_temp.aud(null))),
  ('a_actor',   pg_temp.rb(14, pg_temp.upd_cancel(), '{"actor_id":"a8a8a8a8-0000-4000-8000-0000000000c1","reason":"x"}')),
  ('a_cron',    pg_temp.rb(14, pg_temp.upd_cancel(), '{"actor_role":"cron","reason":"x"}')),
  ('a_reserved',pg_temp.rb(14, pg_temp.upd_cancel(), '{"reason":"Materialization forged"}')),
  ('wrong_link',pg_temp.rb(16, pg_temp.upd_cancel(), pg_temp.aud(null))),
  ('fp_unique', pg_temp.rb(17, pg_temp.upd_cancel(), pg_temp.aud(null))),
  ('fp_two',    pg_temp.rb(18, pg_temp.upd_cancel(), pg_temp.aud(null))),
  ('adjud',     pg_temp.rb(19, pg_temp.upd_cancel(), pg_temp.aud(null))),
  ('filer',     pg_temp.rb(20, pg_temp.upd_cancel(), pg_temp.aud(null)));
insert into t_r values ('link_rewrite', pg_temp.sqlstate_of(format($q$update public.guard_requests set materialized_movement_id = null where id = %L$q$, pg_temp.q(21))));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000d1');
insert into t_r values ('ro', pg_temp.rb(15, pg_temp.upd_cancel(), pg_temp.aud(null)));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000e1');
insert into t_r values ('supcls', pg_temp.rb(15, pg_temp.upd_cancel(), pg_temp.aud(null)));
select set_config('request.jwt.claims', '{"role":"authenticated"}', true);
insert into t_r values ('nosub', pg_temp.rb(22, pg_temp.upd_cancel(), pg_temp.aud(null)));
reset role;
select is((select string_agg(k || '=' || (reply->>'sqlstate'), ',' order by k) from t_r where k in ('k_guard','k_store','k_actor','k_role','a_actor','a_cron','a_reserved')),
          'a_actor=22023,a_cron=22023,a_reserved=42501,k_actor=22023,k_guard=22023,k_role=22023,k_store=22023',
          'a guard / store / actor / role key is 22023 and the reserved materialization reason 42501 (catches a caller steering the restore or forging the audit row)');
select is(pg_temp.snap(14), (select v from t_s0 where k = 'b14'), 'forged keys: nothing changed (guard, request, movement, audit)');
select is((select reply->>'sqlstate' from t_r where k = 'ro'), '42501', 'admin tier without Deployment edit: 42501');
select is((select reply->>'sqlstate' from t_r where k = 'supcls'), '42501', 'F1: active supervisor with a leftover unrestricted classification: 42501 (catches a right that skips the tier)');
select is((select reply->>'sqlstate' from t_r where k = 'nosub'), '42501', 'authenticated claims with no subject: refused');
select is(pg_temp.snap(15) || pg_temp.snap(22), (select v from t_s0 where k = 'b15') || (select v from t_s0 where k = 'b22'), 'refused callers: all rows unchanged');
select is((select reply from t_r where k = 'wrong_link'), '{"status":"conflict","reason":"link_unproven"}'::jsonb, 'a link to ANOTHER movement of the SAME guard is link_unproven (catches deleting the wrong movement)');
select is(pg_temp.snap(16), (select v from t_s0 where k = 'b16'), 'link_unproven: nothing written (guard still on leave, both movements, request approved, no audit)');
select is((select coalesce(reply->>'status', reply::text) from t_r where k = 'fp_unique'), 'restored', 'a unique fingerprint match (no posting row) restores');
select is((select reply->>'reason' from t_r where k = 'fp_two'), 'link_ambiguous', 'two movements fitting the fingerprint: link_ambiguous');
select is(pg_temp.snap(18), (select v from t_s0 where k = 'b18'), 'link_ambiguous: nothing written');
select is((select coalesce(reply->>'status', reply::text) from t_r where k = 'adjud'), 'restored', 'a super-admin adjudicated link restores');
select is((select coalesce(reply->>'status', reply::text) from t_r where k = 'filer'), 'restored', 'a Deployment-editor FILER cancelling their own request restores');
select is((select actor_role || ':' || actor_id::text from public.guard_request_audit where request_id = pg_temp.q(20)), 'admin:a8a8a8a8-0000-4000-8000-0000000000a1',
          'Deployment-editor filer: the audit row is the admin role (owner decision 2026-12-13) with the caller as actor (catches a sent role)');
select is((select cancelled_actor_role from public.guard_requests where id = pg_temp.q(20)), 'admin', 'the request carries the admin cancelled_actor_role');
select is((select reply->>'sqlstate' from t_r where k = 'link_rewrite'), '42501', 'file B: a session cannot rewrite materialized_movement_id (G5)');
select is((select count(*)::int from public.guard_requests where id = pg_temp.q(21) and materialized_movement_id is not null), 1, 'the refused link rewrite left the link');

-- ===== file B trigger: the legitimate link writers still pass (#2900 PR 4, G5) =================================================
-- Failure caught: a link guard that tests the session (session_user / the JWT role) instead of current_user would block the movement FK's ON DELETE SET NULL
-- (it runs as the table owner inside a session's DELETE) or service_role, so deleting or re-posting a movement would start failing in production.
select pg_temp.mk(23, 'on_sick_leave', 'host', 'approved');   -- an editor deletes the linked movement directly: the FK's SET NULL clears the link
select pg_temp.mk(24, 'on_sick_leave', 'host', 'approved');   -- service_role clears / re-points the link itself
set local role authenticated;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1');
insert into t_r values ('fk_delete', pg_temp.sqlstate_of(format($q$delete from public.guard_movement_reports where id = %L$q$, ('b8b8b8b8-0000-4000-8000-' || lpad('23', 12, '0'))::uuid)));
reset role;
select is((select reply->>'sqlstate' from t_r where k = 'fk_delete') || '|' || (select count(*) from public.guard_movement_reports where guard_id = pg_temp.g(23))::text
          || '|' || (select (materialized_movement_id is null)::text from public.guard_requests where id = pg_temp.q(23)), '42501|1|false',
          'DENY (#2900 PR 8 conversion: was ALLOW): a session can no longer delete the linked movement directly (no DELETE privilege); the movement and the request link stay (the FK SET NULL still clears the link when a DEFINER entry point deletes the movement)');
grant all on t_r to service_role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into t_r values ('svc_write', pg_temp.sqlstate_of(format($q$update public.guard_requests set materialized_movement_id = null where id = %L$q$, pg_temp.q(24))));
reset role;
select is((select reply->>'sqlstate' from t_r where k = 'svc_write') || '|' || (select (materialized_movement_id is null)::text from public.guard_requests where id = pg_temp.q(24)), 'ok|true',
          'ALLOW: service_role can still change the link (catches the trigger refusing the system writer)');

-- ===== #2900 PR 4 review round 1: R1-B1 .. R1-F2 ===============================================================================
-- 30 (+ request 130 of the SAME guard, a stale link to 30's movement, no posting) · 32 service_role naming a user · 33 / 34 / 35 expected-store veto · 36 approval stamps on a cancel · 37 sent cancelled_at
-- 38 lost double cancel · 39 cancelled movement · 40 un-applied movement · 41 dead movement of ANOTHER guard (42)
select pg_temp.mk(n, 'on_sick_leave', 'host', 'approved') from generate_series(30, 42) n where n not in (31, 35);
select pg_temp.mk(35, 'on_sick_leave', 'host', 'approved', 'vacation_leave');
-- 43: an approved request whose link is NULL (R2-S1: the one starting state the older live-link guard lets a service_role session through, so only the new trigger can refuse it)
select pg_temp.mk(43, 'on_sick_leave', 'host', 'approved');
update public.guard_requests set materialized_movement_id = null where id = pg_temp.q(43);
insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, admin_assigned_detachment_id, start_date, date_submitted, materialized_movement_id)
values (pg_temp.q(130), 'transfer', 'approved', pg_temp.g(30), 'a8a8a8a8-0000-4000-8000-0000000000c1', pg_temp.sid('home'), pg_temp.sid('host'), '2026-11-01', '2026-10-30', 'b8b8b8b8-0000-4000-8000-000000000030');
update public.guard_requests set admin_assigned_detachment_id = pg_temp.sid('host') where id = pg_temp.q(30);
update public.guard_movement_reports set review_status = 'cancelled' where id = 'b8b8b8b8-0000-4000-8000-000000000039';
update public.guard_movement_reports set applied_to_status = false, review_status = 'pending' where id = 'b8b8b8b8-0000-4000-8000-000000000040';
update public.guard_movement_reports set guard_id = pg_temp.g(42), review_status = 'cancelled' where id = 'b8b8b8b8-0000-4000-8000-000000000041';
create function pg_temp.rx(n int, p_expdet uuid) returns jsonb language plpgsql as $f$
begin
  return public.gm_revert_request_bound(pg_temp.q(n), 'approved', pg_temp.upd_cancel(), pg_temp.aud(null), false, p_expected_movement_id => ('b8b8b8b8-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, p_expected_restore_det => p_expdet);
exception when others then return jsonb_build_object('sqlstate', sqlstate);
end $f$;
insert into t_s0 select 's' || n, pg_temp.snap(n) from generate_series(30, 42) n;
set local role authenticated;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1');
insert into t_r values
  ('b1_deny',   public.gm_revert_request_bound(pg_temp.q(130), 'approved', pg_temp.upd_cancel(), pg_temp.aud(null), false, p_expected_movement_id => 'b8b8b8b8-0000-4000-8000-000000000030', p_expected_restore_det => pg_temp.sid('home'))),
  ('b2b_deny',  pg_temp.rx(30, pg_temp.sid('home'))),
  ('b3_deny',   pg_temp.rx(33, pg_temp.sid('host'))),
  ('b3_allow',  pg_temp.rx(34, pg_temp.sid('home'))),
  ('b3_nontr',  pg_temp.rx(35, pg_temp.sid('home'))),
  ('b4_deny',   pg_temp.rb(36, pg_temp.upd_cancel() || '{"approved_by":null}', pg_temp.aud(null))),
  ('b5',        pg_temp.rb(37, jsonb_build_object('status', 'cancelled', 'cancelled_at', '2999-01-01T00:00:00Z'), pg_temp.aud(null))),
  ('f1_first',  pg_temp.rv(38, 'approved', pg_temp.upd_cancel(), 'home', true)),
  ('f1_second', pg_temp.rv(38, 'approved', pg_temp.upd_cancel(), 'home', true)),
  ('f2_cancel', pg_temp.rv(39, 'approved', pg_temp.upd_cancel(), 'home', true)),
  ('f2_unappl', pg_temp.rv(40, 'approved', pg_temp.upd_cancel(), 'home', true)),
  ('f2_other',  pg_temp.rv(41, 'approved', pg_temp.upd_cancel(), 'home', true));
reset role;
grant all on t_r to service_role;
set local role service_role;
select set_config('request.jwt.claims', '{"sub":"a8a8a8a8-0000-4000-8000-0000000000a1","role":"service_role"}', true);
insert into t_r values ('b2_named', pg_temp.sqlstate_of(format($q$update public.guard_requests set materialized_movement_id = 'b8b8b8b8-0000-4000-8000-000000000043' where id = %L$q$, pg_temp.q(43))));
reset role;
select is((select reply from t_r where k = 'b1_deny'), '{"status":"conflict","reason":"link_ambiguous"}'::jsonb, 'R1-B1 (reason changed by R2-B1: the other-link check now fires before the evidence legs): a request whose stale link names a movement ANOTHER request links and has posted is refused (catches the fingerprint deleting that request''s proven movement)');
select is((select reply from t_r where k = 'b2b_deny'), '{"status":"conflict","reason":"link_ambiguous"}'::jsonb, 'R2-B1 DENY: the posting-proven owner of a movement another approved request also links is link_ambiguous (catches the delete clearing that request''s link by ON DELETE SET NULL)');
select is((select (materialized_movement_id is not null)::text || '|' || status from public.guard_requests where id = pg_temp.q(130)), 'true|approved', 'R2-B1: and the other request keeps its link and its status (the owner''s cancel wrote nothing: the movement and request 30 are checked by snap(30) below)');
select is(pg_temp.snap(30), (select v from t_s0 where k = 's30'), 'R1-B1: nothing written: the other request keeps its link, the movement stays, no audit row');
select is((select reply->>'sqlstate' from t_r where k = 'b2_named'), '42501', 'R1-B2 DENY: a service_role session that names a user cannot change the link (catches the literal authenticated / anon test)');
select is((select (materialized_movement_id is null)::text from public.guard_requests where id = pg_temp.q(43)), 'true', 'R1-B2: and the link is untouched (the no-subject service_role ALLOW is svc_write above)');
select is((select reply from t_r where k = 'b3_deny'), '{"status":"conflict","reason":"request_state"}'::jsonb, 'R1-B3 DENY: a transfer whose home store is not the one the caller confirmed is request_state');
select is(pg_temp.snap(33), (select v from t_s0 where k = 's33'), 'R1-B3: nothing written (guard, request, movement)');
select is((select reply->>'status' from t_r where k = 'b3_allow'), 'restored', 'R1-B3 ALLOW: the matching store proceeds');
select is((select reply from t_r where k = 'b3_nontr'), '{"status":"conflict","reason":"request_state"}'::jsonb, 'R1-B3: a store sent for a request whose derived store is none is request_state (a veto, never a target)');
select is((select reply->>'sqlstate' from t_r where k = 'b4_deny'), '22023', 'R1-B4 DENY: approved_by on an approved -> cancelled is refused (the ALLOW is the approved -> pending undo cases above)');
select is(pg_temp.snap(36), (select v from t_s0 where k = 's36'), 'R1-B4: nothing written');
select is((select (cancelled_at < now() + interval '1 day')::text from public.guard_requests where id = pg_temp.q(37)) || '|' || (select reply->>'status' from t_r where k = 'b5'), 'true|restored', 'R1-B5: a sent far-future cancelled_at is ignored (stamped now())');
select is((select reply->>'status' from t_r where k = 'f1_first') || '|' || (select reply::text from t_r where k = 'f1_second'), 'restored|{"reason": "request_state", "status": "conflict"}', 'R1-F1: the lost double cancel answers request_state, not 55000');
select is((select reply->>'status' || '|' || (reply->>'movement_released' is not null)::text from t_r where k = 'f2_cancel'), 'restored|true', 'R1-F2: a cancelled linked movement is released');
select is(pg_temp.snap(39), 'on_sick_leave|host / cancelled|admin|false|1 / mv 1 / link false', 'R1-F2: request cancelled, link cleared, guard NOT moved, movement row left');
select is(pg_temp.snap(40), 'on_sick_leave|host / cancelled|admin|false|1 / mv 1 / link false', 'R1-F2: an un-applied linked movement is released the same way');
select is((select reply->>'sqlstate' from t_r where k = 'f2_other') || '|' || pg_temp.snap(41), '42501|' || (select v from t_s0 where k = 's41'), 'R1-F2: a dead movement of ANOTHER guard is still refused, nothing written');

-- ===== lock order, static (plan 3.7) ========================================================================================
-- Failure caught: a body that takes the movement before the request or the store, or writes before every lock is held, deadlocks against materialize_one_request
-- (guard -> request -> store -> movement) under two sessions. Read from prosrc (the same technique as gm_review_movement's lock-order test); no two-session harness exists for this pair.
create function pg_temp.bcode() returns text language sql as $f$
  select p.prosrc from pg_proc p where p.oid = to_regprocedure('public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid)') $f$;
select ok(regexp_instr(pg_temp.bcode(), 'FROM public\.employees e WHERE e\.id = v_pre\.subject_guard_id FOR UPDATE') > 0
          and regexp_instr(pg_temp.bcode(), 'FROM public\.employees e WHERE e\.id = v_pre\.subject_guard_id FOR UPDATE') < regexp_instr(pg_temp.bcode(), 'FROM public\.guard_requests r WHERE r\.id = p_request_id FOR UPDATE')
          and regexp_instr(pg_temp.bcode(), 'FROM public\.guard_requests r WHERE r\.id = p_request_id FOR UPDATE') < regexp_instr(pg_temp.bcode(), 'FROM public\.detachments d WHERE d\.id = v_rdet FOR SHARE')
          and regexp_instr(pg_temp.bcode(), 'FROM public\.detachments d WHERE d\.id = v_rdet FOR SHARE') < regexp_instr(pg_temp.bcode(), 'FROM public\.guard_movement_reports m WHERE m\.id = v_mid FOR UPDATE'),
          'lock order: guard FOR UPDATE, then request FOR UPDATE, then store FOR SHARE, then movement FOR UPDATE (same as materialize_one_request)');
select ok(regexp_instr(pg_temp.bcode(), 'FROM public\.guard_movement_reports m WHERE m\.id = v_mid FOR UPDATE') > 0
          and regexp_instr(pg_temp.bcode(), 'FROM public\.guard_movement_reports m WHERE m\.id = v_mid FOR UPDATE') < least(regexp_instr(pg_temp.bcode(), 'UPDATE public\.employees e SET'), regexp_instr(pg_temp.bcode(), 'UPDATE public\.guard_requests r SET'),
                                                                                                     regexp_instr(pg_temp.bcode(), 'DELETE FROM public\.guard_movement_reports'), regexp_instr(pg_temp.bcode(), 'INSERT INTO public\.guard_request_audit')),
          'lock order: every lock is held before the first write');
select ok(pg_temp.bcode() ~ 'BEGIN\s+PERFORM public\._gm_require\(''deployment_edit''\);', 'the Deployment gate is the first statement (no read or lock before the right is known)');


-- ===== R2-F4: a reply with no usable status fails CLOSED ================================================================
-- Unreachable with the real restore function (it always answers a status), so the proof swaps in a double INSIDE this rolled-back
-- transaction: it answers SQL NULL / '{}' instead. The wrapper must hand the reply back and write NOTHING (no request change, no audit
-- row), where a bare "NOT IN" test would be NULL and fall through to the request UPDATE.
create or replace function public.gm_restore_guard_after_request_revert(p_guard_id uuid, p_restore_det uuid, p_restore_det_given boolean,
  p_unassign_if_store_closed boolean default false) returns jsonb language sql as $f$
  select case when p_guard_id = pg_temp.g(12) then null::jsonb else '{}'::jsonb end $f$;
set local role authenticated;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1');
insert into t_r values
  ('null_reply',  pg_temp.rv(12, 'approved', pg_temp.upd_cancel(), 'home', true)),
  ('empty_reply', pg_temp.rv(13, 'approved', pg_temp.upd_cancel(), 'home', true));
reset role;
select is((select reply from t_r where k = 'null_reply'), null::jsonb, 'R2-F4: a NULL restore reply is returned as it is');
select is(pg_temp.st(12) || ' / ' || pg_temp.rq(12), 'on_sick_leave|host / approved|-|false|0', 'R2-F4: NULL reply: the request is untouched and no audit row was written');
select is((select reply from t_r where k = 'empty_reply'), '{}'::jsonb, 'R2-F4: a reply without a status is returned as it is');
select is(pg_temp.st(13) || ' / ' || pg_temp.rq(13), 'on_sick_leave|host / approved|-|false|0', 'R2-F4: status-less reply: the request is untouched and no audit row was written');



select * from finish();
rollback;
