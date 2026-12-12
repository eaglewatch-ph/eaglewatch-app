-- Proof for X1 (issue #1811, from 3a R2-F5; PR 3b-1, migration 20261128100000_closed_store_batch_paths.sql): the materialized movement's DELETE and the
-- request's materialized_movement_id clear happen INSIDE public.gm_revert_request_restoring_guard, in the same transaction as the guard restore and the
-- request's status change, executed as the REAL session roles (`set local role` + request.jwt.claims) on the replayed schema. Run by `supabase test db`.
-- #2900 PR 4 (conversion rule): the restore is now public.gm_revert_request_bound (20270128140000, SECURITY DEFINER, Deployment editors only): guard, restore store, movement,
-- audit actor and role are derived, never sent, and every call needs link evidence (here: the guard_request_postings row the materializer writes). The old SECURITY INVOKER
-- gm_revert_request_restoring_guard is revoked from authenticated (20270128140200). Outcomes are unchanged except the cases whose description says "changed" or names a new SQLSTATE (a sent key is 22023; the old restore's service-key cases are 42501 by the grant).
-- Everything else about the function is pinned by gm_revert_request_restoring_guard.test.sql.
--
--   - restored        -> request change + restore + movement delete + link clear commit together (one delete audit row in guard_movement_audit)
--   - guard_out       -> the request change commits, the guard AND the movement AND the link are KEPT (the movement is the record, R3-F2)
--   - store_closed    -> NOTHING written: movement and link kept, request keeps its status
--   - request_state   -> nothing written, movement and link kept
--   - a failing delete (a trigger raises) rolls back the restore and the request change too, the error is not swallowed
--   - lost reply: after a committed revert the retry finds the request in its new status: conflict request_state, NO second restore, NO second delete
--
-- #2647 PR B (migration 20270122110300_guard_request_write_rules.sql) on top of #3151 (20270121130000): the restore RPC is a Deployment editor's. a1 is a Deployment editor (admin with the
-- 'deployment' classification: the cases above, cancel and undo with their same-transaction movement delete and link clear, run as a1), a2 a super_admin editor, a3 an inactive editor, a4 a
-- RESTRICTED admin (no classification: it cannot edit Deployment), c1 a supervisor. The last sections prove the refusals: the link of a kept movement cannot be erased by a separate write (L1-L3),
-- a bare movement delete is refused for a restricted admin (since #2900 PR 8 by the missing DELETE privilege for every session, 42501; before it the RLS delete policy hid the row; the trigger refuses a service key that names one) (D1, D2), the restore RPC
-- refuses a restricted admin (a session or a named service key) and the system with 42501 before it writes anything (R2), and refuses a service key that names a non-admin / an inactive admin /
-- another actor (R1), while a named editor's call restores (R2). The marker of the earlier drafts (RPC-only evidence for a restricted admin) is gone with that allowance.
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(115);

insert into auth.users (id, email, aud, role) values
  ('a7a7a7a7-0000-4000-8000-0000000000a1', 'pgtap-rmc-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000c1', 'pgtap-rmc-super@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000a2', 'pgtap-rmc-editor@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000a3', 'pgtap-rmc-inactive@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000a4', 'pgtap-rmc-restricted@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin', 'super_admin'], status = 'active' where id = 'a7a7a7a7-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['admin', 'super_admin'], status = 'inactive' where id = 'a7a7a7a7-0000-4000-8000-0000000000a3';
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active' where id = 'a7a7a7a7-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['admin'], status = 'active' where id = 'a7a7a7a7-0000-4000-8000-0000000000a4';   -- restricted: no classification
update public.profiles set roles = array['supervisor'], status = 'active' where id = 'a7a7a7a7-0000-4000-8000-0000000000c1';
insert into public.clients (id, name) values ('c7c7c7c7-0000-4000-8000-000000000002', 'pgTAP RMC Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d7d7d7d7-0000-4000-8000-0000000000a1', 'pgTAP RMC Host', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000002', '2025-01-01'),
  ('d7d7d7d7-0000-4000-8000-0000000000a2', 'pgTAP RMC Home', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000002', '2025-01-01');
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date)
values ('d7d7d7d7-0000-4000-8000-0000000000a3', 'pgTAP RMC Closed', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000002', '2025-01-01', 'terminated', '2026-10-31');

create function pg_temp.g(n int) returns uuid language sql immutable as $f$ select ('e7e7e7e7-0000-4000-8000-0000000001' || lpad(n::text, 2, '0'))::uuid $f$;
create function pg_temp.q(n int) returns uuid language sql immutable as $f$ select ('f7f7f7f7-0000-4000-8000-0000000001' || lpad(n::text, 2, '0'))::uuid $f$;
create function pg_temp.mid(n int) returns uuid language sql immutable as $f$ select ('b7b7b7b7-0000-4000-8000-0000000001' || lpad(n::text, 2, '0'))::uuid $f$;
create function pg_temp.sid(p text) returns uuid language sql immutable as $f$
  select case p when 'host' then 'd7d7d7d7-0000-4000-8000-0000000000a1'::uuid when 'home' then 'd7d7d7d7-0000-4000-8000-0000000000a2'::uuid
                when 'closed' then 'd7d7d7d7-0000-4000-8000-0000000000a3'::uuid end
$f$;
-- a guard on leave at the host, its approved request, and the movement that request materialized (linked through materialized_movement_id)
create function pg_temp.mk(n int, p_status text, p_req_status text, p_type text default 'transfer', p_req_store text default 'home', p_link boolean default true)
returns void language plpgsql as $f$
begin
  insert into public.employees (id, employee_type, status, detachment_id) values (pg_temp.g(n), 'guard', p_status, pg_temp.sid('host'));
  insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, applied_to_status, prior_status)
  values (pg_temp.mid(n), pg_temp.g(n), pg_temp.sid('host'), 'assignment_order', '2026-11-01', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', true, 'on_duty');
  insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted, materialized_movement_id)
  values (pg_temp.q(n), p_type, p_req_status, pg_temp.g(n), 'a7a7a7a7-0000-4000-8000-0000000000c1', pg_temp.sid(p_req_store), '2026-11-01',
          case when p_type = 'transfer' then null else '2026-11-02'::date end, '2026-10-30', case when p_link then pg_temp.mid(n) else null end);
  -- link evidence (plan 3.6): the owner-only posting row the materializer writes for a linked request
  if p_link then
    insert into public.guard_request_postings (request_id, movement_id, employee_id, request_type, start_date)
    values (pg_temp.q(n), pg_temp.mid(n), pg_temp.g(n), p_type, '2026-11-01');
  end if;
end $f$;
create function pg_temp.upd_cancel() returns jsonb language sql as $f$
  select jsonb_build_object('status', 'cancelled', 'cancelled_at', now()) $f$;   -- cancelled_by / cancelled_actor_role are derived now (a sent key is 22023)
create function pg_temp.upd_undo() returns jsonb language sql as $f$
  select jsonb_build_object('status', 'pending', 'approved_at', null, 'approved_by', null) $f$;
create function pg_temp.aud() returns jsonb language sql as $f$
  select jsonb_build_object('reason', 'pgtap') $f$;   -- actor and role are derived
-- the RPC, wrapped so a raise shows as a value ({"sqlstate": ...}) and rolls back its own writes
create function pg_temp.rv(n int, p_from text, p_upd jsonb, p_det text, p_given boolean, p_flag boolean default false) returns jsonb language plpgsql as $f$
begin
  -- p_det / p_given are ignored: the guard and the store are derived from the request (a transfer only)
  return public.gm_revert_request_bound(pg_temp.q(n), p_from, p_upd, pg_temp.aud(), p_flag, p_expected_movement_id => pg_temp.mid(n), p_expected_restore_det => (select case when r2.request_type = 'transfer' then r2.detachment_id end from public.guard_requests r2 where r2.id = pg_temp.q(n)));
exception when others then
  return jsonb_build_object('sqlstate', sqlstate);
end $f$;
create function pg_temp.st(n int) returns text language sql as $f$   -- 'guard status|store label'
  select e.status || '|' || coalesce(case e.detachment_id when 'd7d7d7d7-0000-4000-8000-0000000000a1' then 'host' when 'd7d7d7d7-0000-4000-8000-0000000000a2' then 'home'
                                                          when 'd7d7d7d7-0000-4000-8000-0000000000a3' then 'closed' end, '-')
    from public.employees e where e.id = pg_temp.g(n)
$f$;
create function pg_temp.rq(n int) returns text language sql as $f$   -- 'request status|movement link set?|movement row exists?'
  select r.status || '|' || (r.materialized_movement_id is not null)::text || '|' || exists (select 1 from public.guard_movement_reports m where m.id = pg_temp.mid(n))::text
    from public.guard_requests r where r.id = pg_temp.q(n)
$f$;
create function pg_temp.del_audits(n int) returns int language sql as $f$
  select count(*)::int from public.guard_movement_audit a where a.movement_id = pg_temp.mid(n) and a.op = 'delete' $f$;
create function pg_temp.as_user(p_sub text) returns void language sql as $f$
  select set_config('request.jwt.claims', '{"sub":"' || p_sub || '","role":"authenticated"}', true)
$f$;
-- a service key that names a user (R4-1: it is that user)
create function pg_temp.as_named(p_sub text) returns void language sql as $f$
  select set_config('request.jwt.claims', '{"sub":"' || p_sub || '","role":"service_role"}', true)
$f$;
-- the restore RPC with a caller-chosen update and audit (a forged key shows as 22023), a raise shown as its SQLSTATE
create function pg_temp.rvx(n int, p_from text, p_upd jsonb, p_audit jsonb) returns jsonb language plpgsql as $f$
begin
  return public.gm_revert_request_bound(pg_temp.q(n), p_from, p_upd, p_audit, false, p_expected_movement_id => pg_temp.mid(n), p_expected_restore_det => (select case when r2.request_type = 'transfer' then r2.detachment_id end from public.guard_requests r2 where r2.id = pg_temp.q(n)));
exception when others then
  return jsonb_build_object('sqlstate', sqlstate);
end $f$;
create function pg_temp.aud_by(p_actor text, p_role text) returns jsonb language sql as $f$
  select jsonb_build_object('actor_id', p_actor, 'actor_role', p_role, 'reason', 'pgtap') $f$;
create function pg_temp.upd_cancel_by(p_actor text, p_role text) returns jsonb language sql as $f$
  select jsonb_build_object('status', 'cancelled', 'cancelled_at', now(), 'cancelled_by', p_actor, 'cancelled_actor_role', p_role) $f$;
create function pg_temp.clr(n int) returns text language sql as $f$ select format('update public.guard_requests set materialized_movement_id = null where id = %L', pg_temp.q(n)) $f$;
create function pg_temp.bare(n int) returns text language sql as $f$ select format('delete from public.guard_movement_reports where id = %L', pg_temp.mid(n)) $f$;
create function pg_temp.aud_rows(n int) returns int language sql as $f$ select count(*)::int from public.guard_request_audit where request_id = pg_temp.q(n) $f$;
create temp table t_r(k text primary key, reply jsonb);
grant all on t_r to authenticated, service_role;

-- ===== shape and grants (unchanged by X1: INVOKER, same SET, same ACL) ==========================================================
select is((select prosecdef from pg_proc where oid = to_regprocedure('public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid)')),
          true, 'it is SECURITY DEFINER now (the movement delete no longer runs under the caller''s RLS: the function itself checks Deployment edit)');
select ok((select 'search_path=""' = any (p.proconfig) and 'lock_timeout=5s' = any (p.proconfig) and cardinality(p.proconfig) = 2
             from pg_proc p where p.oid = to_regprocedure('public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid)')),
          'proconfig is exactly search_path = empty and lock_timeout = 5s (h33)');
select is((select array_agg(distinct pg_get_userbyid(a.grantee)::text order by pg_get_userbyid(a.grantee)::text)
             from pg_proc p, aclexplode(p.proacl) a where p.oid = to_regprocedure('public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid)')),
          array['authenticated', 'postgres'], 'the ACL is the owner and authenticated (no PUBLIC, no anon, no service_role)');
select is(has_function_privilege('anon', to_regprocedure('public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid)'), 'EXECUTE'), false, 'anon cannot execute');
select ok((select exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'guard_movement_reports' and policyname = 'gmv: admin delete' and cmd = 'DELETE')),
          'the DELETE policy exists: "gmv: admin delete" (the admin tier; the DEFINER function does not rely on it, bare deletes below still do)');

-- ===== fixtures per case ===================================================================================================
select pg_temp.mk(1, 'on_sick_leave', 'approved');                       -- cancel, home open: restore + request + movement delete + link clear together
select pg_temp.mk(2, 'on_sick_leave', 'approved');                       -- undo-approval, home open
select pg_temp.mk(3, 'on_sick_leave', 'approved', 'transfer', 'closed'); -- cancel, home CLOSED: refused, nothing written
select pg_temp.mk(4, 'on_sick_leave', 'approved', 'transfer', 'closed'); -- cancel, home closed + confirm: restored without a store, movement deleted
select pg_temp.mk(5, 'resigned', 'approved');                            -- guard out: request commits, guard + movement + link kept
select pg_temp.mk(6, 'on_sick_leave', 'cancelled');                      -- request already cancelled meanwhile: request_state, nothing deleted
select pg_temp.mk(7, 'on_sick_leave', 'approved');                       -- denied role
select pg_temp.mk(8, 'on_sick_leave', 'approved');                       -- the delete fails (a trigger raises): everything rolls back
select pg_temp.mk(9, 'on_sick_leave', 'approved', 'transfer', 'home', false);   -- a request with no materialized movement: nothing to delete
-- R1-F1: an open AWOL case points at the materialized movement (awol_cases.closing_movement_id, NO ACTION): the delete cannot run, the revert must still commit
select pg_temp.mk(10, 'on_sick_leave', 'approved');   -- cancel
select pg_temp.mk(11, 'on_sick_leave', 'approved');   -- undo-approval
insert into public.awol_cases (employee_id, closing_movement_id) values (pg_temp.g(10), pg_temp.mid(10)), (pg_temp.g(11), pg_temp.mid(11));
-- #2647 PR B: 13 guard_out cancel · 14 guard_out undo · 15 approved + posting proof (D1) · 16 un-approve then bare delete · 17 editor deletes · 18 named service deletes ·
-- 19 service_role (no sub) deletes · 20 owner deletes · 21 / 22 / 23 R1 (unmaterialized pending requests filed by the supervisor c1) · 24 / 25 / 26 R2 (approved, materialized)
select pg_temp.mk(13, 'resigned', 'approved'); select pg_temp.mk(14, 'resigned', 'approved'); select pg_temp.mk(15, 'on_sick_leave', 'approved');
select pg_temp.mk(16, 'on_sick_leave', 'approved'); select pg_temp.mk(17, 'on_sick_leave', 'approved'); select pg_temp.mk(18, 'on_sick_leave', 'approved');
select pg_temp.mk(19, 'on_sick_leave', 'approved'); select pg_temp.mk(20, 'on_sick_leave', 'approved');
select pg_temp.mk(21, 'on_sick_leave', 'pending', 'transfer', 'home', false); select pg_temp.mk(22, 'on_sick_leave', 'pending', 'transfer', 'home', false);
select pg_temp.mk(23, 'on_sick_leave', 'pending', 'transfer', 'home', false);
select pg_temp.mk(24, 'on_sick_leave', 'approved'); select pg_temp.mk(25, 'on_sick_leave', 'approved'); select pg_temp.mk(26, 'on_sick_leave', 'approved');
-- (15's proof of posting, which a delete of the movement must not drop, is the row mk wrote)
-- the failing delete of case 8 (test-local trigger, rolled back with everything)
create function public.pgtap_rmc_block_delete() returns trigger language plpgsql as $f$
begin
  if old.id = 'b7b7b7b7-0000-4000-8000-000000000108' then raise exception 'pgtap: delete blocked' using errcode = 'P0001'; end if;
  return old;
end $f$;
create trigger pgtap_rmc_block_delete before delete on public.guard_movement_reports for each row execute function public.pgtap_rmc_block_delete();

-- ===== admin ===============================================================================================================
set local role authenticated;
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a1');
insert into t_r values
  ('cancel_ok', pg_temp.rv(1, 'approved', pg_temp.upd_cancel(), 'home', true)),
  ('undo_ok',   pg_temp.rv(2, 'approved', pg_temp.upd_undo(), 'home', true)),
  ('cancel_cl', pg_temp.rv(3, 'approved', pg_temp.upd_cancel(), 'closed', true)),
  ('cancel_cf', pg_temp.rv(4, 'approved', pg_temp.upd_cancel(), 'closed', true, true)),
  ('out',       pg_temp.rv(5, 'approved', pg_temp.upd_cancel(), 'home', true)),
  ('stale',     pg_temp.rv(6, 'approved', pg_temp.upd_cancel(), 'home', true)),
  ('blocked',   pg_temp.rv(8, 'approved', pg_temp.upd_cancel(), 'home', true)),
  ('nolink',    pg_temp.rv(9, 'approved', pg_temp.upd_cancel(), 'home', true)),
  ('fk_cancel', pg_temp.rv(10, 'approved', pg_temp.upd_cancel(), 'home', true)),
  ('fk_undo',   pg_temp.rv(11, 'approved', pg_temp.upd_undo(), 'home', true));
reset role;

-- success: cancel
select is((select reply from t_r where k = 'cancel_ok'), jsonb_build_object('status', 'restored', 'restored_status', 'on_duty', 'movement_deleted', pg_temp.mid(1)),
          'cancel, open home store: restored, and the reply names the movement the same transaction deleted');
select is(pg_temp.st(1) || ' / ' || pg_temp.rq(1), 'on_duty|home / cancelled|false|false',
          'cancel commits the guard restore, the request status, the link clear AND the movement delete together');
select is(pg_temp.del_audits(1), 1, 'the movement delete left exactly ONE delete row in guard_movement_audit (the trail of what was removed)');
select is((select count(*)::int from public.guard_request_audit where request_id = pg_temp.q(1)), 1, 'and exactly one guard_request_audit row');

-- success: undo-approval
select is((select reply from t_r where k = 'undo_ok'), jsonb_build_object('status', 'restored', 'restored_status', 'on_duty', 'movement_deleted', pg_temp.mid(2)), 'undo-approval, open home store: restored + movement deleted');
select is(pg_temp.st(2) || ' / ' || pg_temp.rq(2), 'on_duty|home / pending|false|false', 'undo-approval commits all four writes: guard back, request pending, link cleared, movement gone');
select is(pg_temp.del_audits(2), 1, 'one delete audit row for the undo-approval too');

-- refusal: store closed
select is((select reply->>'reason' from t_r where k = 'cancel_cl'), 'store_closed', 'cancel whose home store closed: refused with store_closed');
select is(pg_temp.st(3) || ' / ' || pg_temp.rq(3), 'on_sick_leave|host / approved|true|true',
          'closed-store refusal writes NOTHING: guard untouched, request still approved, movement and link KEPT (retryable)');
select is(pg_temp.del_audits(3), 0, 'and no delete audit row');

-- confirmed cancel onto a closed home: restored without a store, movement deleted
select is((select reply from t_r where k = 'cancel_cf'),
          jsonb_build_object('status', 'restored', 'restored_status', 'on_duty', 'store_closed_unassigned', 'd7d7d7d7-0000-4000-8000-0000000000a3'::uuid, 'movement_deleted', pg_temp.mid(4)),
          'confirmed cancel onto a closed home store: restored without a store, the movement deleted');
select is(pg_temp.st(4) || ' / ' || pg_temp.rq(4), 'on_duty|- / cancelled|false|false', 'confirmed cancel: guard on duty with no store, request cancelled, movement and link gone');

-- guard_out: the movement is kept as the record
select is((select reply from t_r where k = 'out'), jsonb_build_object('status', 'guard_out', 'current_status', 'resigned'), 'a resigned guard: reply guard_out (no movement_deleted)');
select is(pg_temp.st(5) || ' / ' || pg_temp.rq(5), 'resigned|host / cancelled|true|true',
          'guard_out: the request cancel commits, the guard is NOT revived, and the movement and the request''s link to it are KEPT');
select is(pg_temp.del_audits(5), 0, 'guard_out: no delete audit row');

-- request_state: nothing deleted
select is((select reply from t_r where k = 'stale'), '{"status":"conflict","reason":"request_state"}'::jsonb, 'a request no longer in the expected status: conflict request_state');
select is(pg_temp.st(6) || ' / ' || pg_temp.rq(6), 'on_sick_leave|host / cancelled|true|true', 'request_state: guard not restored, movement and link kept');

-- a failing delete rolls the whole revert back and is not swallowed
select is((select reply from t_r where k = 'blocked'), '{"sqlstate":"P0001"}'::jsonb, 'a movement delete that fails raises out of the call (not swallowed)');
select is(pg_temp.st(8) || ' / ' || pg_temp.rq(8) || ' / ' || (select count(*) from public.guard_request_audit where request_id = pg_temp.q(8))::text,
          'on_sick_leave|host / approved|true|true / 0', 'and the guard restore, the request change and its audit row were all rolled back with it');

-- a request with no materialized movement: nothing to delete, the reply is the plain one
-- R2-B2: the restore is only for a request that links its movement, so the unlinked request is refused (it used to restore the guard and cancel the request)
select is((select reply from t_r where k = 'nolink'), '{"status":"conflict","reason":"request_state"}'::jsonb, 'no materialized movement: conflict request_state, no movement_deleted');
select is(pg_temp.st(9) || ' / ' || pg_temp.rq(9), 'on_sick_leave|host / approved|false|true', 'no materialized movement: the restore rolled back with the refusal, the request keeps its status, and the unlinked movement is left alone');

-- ===== denied role ==========================================================================================================
set local role authenticated;
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000c1');
insert into t_r values ('sup', pg_temp.rv(7, 'approved', pg_temp.upd_cancel(), 'home', true));
reset role;
-- #2900 PR 0: the Deployment-edit gate (first statement, 42501) refuses them before the guard row lock; the nothing-written check below is unchanged.
select is((select reply from t_r where k = 'sup'), '{"sqlstate":"42501"}'::jsonb, 'supervisor: refused by the Deployment-edit gate (42501), before any delete');
select is(pg_temp.st(7) || ' / ' || pg_temp.rq(7), 'on_sick_leave|host / approved|true|true', 'denied role: nothing written, the movement is still there');

-- ===== lost reply: the retry after a committed revert ========================================================================
-- Case 1 committed above. The admin's reply was "lost", so they retry the SAME call. Meanwhile somebody put the guard on suspension.
update public.employees set status = 'suspended' where id = pg_temp.g(1);
set local role authenticated;
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a1');
insert into t_r values ('retry', pg_temp.rv(1, 'approved', pg_temp.upd_cancel(), 'home', true));
reset role;
select is((select reply from t_r where k = 'retry'), '{"status":"conflict","reason":"request_state"}'::jsonb, 'retry after the commit: the request is already cancelled, the answer is conflict request_state');
select is(pg_temp.st(1) || ' / ' || pg_temp.rq(1), 'suspended|home / cancelled|false|false', 'retry: NO second restore (the guard stays suspended), nothing re-done');
select is(pg_temp.del_audits(1), 1, 'retry: still exactly one delete audit row (no second delete)');
select is((select count(*)::int from public.guard_request_audit where request_id = pg_temp.q(1)), 1, 'retry: still one request audit row');
-- and the undo-approval retry (case 2, now pending): its from-status approved is gone too
set local role authenticated;
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a1');
insert into t_r values ('retry2', pg_temp.rv(2, 'approved', pg_temp.upd_undo(), 'home', true));
reset role;
select is((select reply from t_r where k = 'retry2'), '{"status":"conflict","reason":"request_state"}'::jsonb, 'retry of an undo-approval: conflict request_state');
select is(pg_temp.del_audits(2), 1, 'retry of an undo-approval: still one delete audit row');

-- R1-F1: a referenced movement is KEPT, the revert still commits, the reply flags it (never 23503 out of the call)
select is((select reply from t_r where k = 'fk_cancel'), jsonb_build_object('status', 'restored', 'restored_status', 'on_duty', 'movement_kept', pg_temp.mid(10)), 'cancel with an AWOL case on the movement: restored, and the reply says movement_kept (no movement_deleted, no error)');
select is(pg_temp.st(10) || ' / ' || (select status from public.guard_requests where id = pg_temp.q(10)), 'on_duty|home / cancelled', 'cancel with a referenced movement: the guard restore and the request change COMMIT');
select is((select count(*)::int from public.guard_movement_reports where id = pg_temp.mid(10)), 1, 'cancel with a referenced movement: the movement is KEPT');
select is((select materialized_movement_id from public.guard_requests where id = pg_temp.q(10)), pg_temp.mid(10), 'cancel with a referenced movement: the link is KEPT (it names the movement left to clean up, as before X1)');
select is((select reply from t_r where k = 'fk_undo'), jsonb_build_object('status', 'restored', 'restored_status', 'on_duty', 'movement_kept', pg_temp.mid(11)), 'undo-approval with an AWOL case on the movement: restored + movement_kept');
select is(pg_temp.st(11) || ' / ' || (select status from public.guard_requests where id = pg_temp.q(11)), 'on_duty|home / pending', 'undo-approval with a referenced movement: guard restore and request change COMMIT');
select is((select count(*)::int from public.guard_movement_reports where id = pg_temp.mid(11)), 1, 'undo-approval with a referenced movement: the movement is KEPT');
select is((select materialized_movement_id from public.guard_requests where id = pg_temp.q(11)), null::uuid, 'undo-approval with a referenced movement: the link is CLEARED (a re-approval can materialize afresh, as before X1)');

-- ===== #2647 PR B: the link of a kept movement, bare movement deletes, and the restore entry check =================================================
-- The cases above ran as the Deployment editor a1 and committed: cancel, undo, the same-transaction movement delete and the same-transaction link clear of an undo with a kept movement
-- (L3 allow: request 11, "undo-approval with a referenced movement: the link is CLEARED"). Now guard_out (13 cancel, 14 undo): the whole movement block is skipped, link AND movement kept.
set local role authenticated;
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a1');
insert into t_r values
  ('out_cancel', pg_temp.rv(13, 'approved', pg_temp.upd_cancel(), 'home', true)),
  ('out_undo',   pg_temp.rv(14, 'approved', pg_temp.upd_undo(), 'home', true));
reset role;
select is((select reply from t_r where k = 'out_cancel') = jsonb_build_object('status', 'guard_out', 'current_status', 'resigned') and (select reply from t_r where k = 'out_undo') = jsonb_build_object('status', 'guard_out', 'current_status', 'resigned'), true,
          'L2: a resigned guard: cancel and undo both reply guard_out');
select is(pg_temp.rq(13) || ' ; ' || pg_temp.rq(14), 'cancelled|true|true ; pending|true|true', 'L2: guard_out keeps the link AND the movement on the cancelled row and on the pending row');
-- back-date the audit rows the RPC wrote (one transaction: now() is constant, so they would satisfy the same-transaction check), and re-link request 11 (its undo cleared the link)
update public.guard_request_audit set occurred_at = occurred_at - interval '1 second' where request_id in (pg_temp.q(10), pg_temp.q(11), pg_temp.q(13), pg_temp.q(14));
update public.guard_requests set materialized_movement_id = pg_temp.mid(11) where id = pg_temp.q(11);
set local role authenticated;
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a4');
select throws_ok(pg_temp.clr(10), '42501', 'guard request: this change needs Deployment edit access', 'L1 DENY a separate write clears the link of a CANCELLED request whose movement was kept (it identifies the movement awaiting cleanup)');
select throws_ok(pg_temp.clr(13), '42501', 'guard request: this change needs Deployment edit access', 'L2 DENY a single bare clear on the guard_out CANCELLED row');
select throws_ok(pg_temp.clr(14), '42501', 'guard request: this change needs Deployment edit access', 'L2 DENY a single bare clear on the guard_out PENDING + linked row (its audit row is from an earlier transaction)');
select throws_ok(pg_temp.clr(11), '42501', 'guard request: this change needs Deployment edit access', 'L3 DENY twin: a bare clear of a pending + linked request with no same-transaction undo audit row (the real undo above cleared it in its own transaction)');
-- D2: bare deletes of the movement of a pending / cancelled+kept / guard_out record, and the un-approve-then-delete chain
select throws_ok(pg_temp.bare(14), '42501', 'permission denied for table guard_movement_reports', 'D2 DENY a bare delete of the movement of a PENDING linked request (guard_out undo) (#2900 PR 8: 42501 for the missing DELETE privilege, the movement stays)');
select throws_ok(pg_temp.bare(10), '42501', 'permission denied for table guard_movement_reports', 'D2 DENY a bare delete of the movement of a cancelled + kept request (42501, not the AWOL foreign key) (#2900 PR 8: 42501 for the missing DELETE privilege, the movement stays)');
select throws_ok(pg_temp.bare(13), '42501', 'permission denied for table guard_movement_reports', 'D2 DENY a bare delete of the movement of a guard_out cancelled request (#2900 PR 8: 42501 for the missing DELETE privilege, the movement stays)');
select throws_ok(format($s$ update public.guard_requests set status = 'pending', approved_at = null, approved_by = null where id = %L $s$, pg_temp.q(16)), '42501', 'guard request: an approved request whose movement is in force cannot be moved off approved directly; use Cancel / Undo approval',
  'D2 chain (changed by #3315): the restricted admin''s direct un-approve of a linked, in-force request is refused (the app undoes through the restore RPC)');
-- the rest of the chain starts from a linked PENDING request: the owner writes that state (an older raw write left such rows; the session write is refused above)
reset role;
update public.guard_requests set status = 'pending', approved_at = null, approved_by = null where id = pg_temp.q(16);
set local role authenticated;
select throws_ok(pg_temp.bare(16), '42501', 'permission denied for table guard_movement_reports', 'D2 DENY ... and then a bare delete of its movement (the FK would clear the link and drop the posting proof) (#2900 PR 8: 42501 for the missing DELETE privilege, the movement stays)');
-- D1: an APPROVED linked request
select throws_ok(pg_temp.bare(15), '42501', 'permission denied for table guard_movement_reports', 'D1 DENY a restricted admin deletes the movement of an APPROVED linked request (#2900 PR 8: 42501 for the missing DELETE privilege, the movement stays)');
select throws_ok(format('select public.gm_delete_movement(%L)', pg_temp.mid(15)), '42501', null::text, 'D1 DENY the same restricted admin calls the real delete entry point gm_delete_movement for that movement: refused 42501 (catches an entry point that opens the delete to a non-editor now that the table path is closed)');
reset role;
select is(pg_temp.rq(15) || ' / ' || (select count(*)::int from public.guard_request_postings where request_id = pg_temp.q(15))::text, 'approved|true|true / 1', 'D1: the movement row, the request link and the posting-proof row are all still there');
select is(pg_temp.rq(10) || ' ; ' || pg_temp.rq(11) || ' ; ' || pg_temp.rq(13) || ' ; ' || pg_temp.rq(14) || ' ; ' || pg_temp.rq(16), 'cancelled|true|true ; pending|true|true ; cancelled|true|true ; pending|true|true ; pending|true|true',
          'L1 / L2 / L3 / D2: every refused clear and delete left the request linked and its movement present');
-- D2 editor allow: a Deployment editor deletes the movement of an approved linked request (the existing admin-delete behaviour)
set local role authenticated;
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a2');
select lives_ok(format('select public.gm_delete_movement(%L)', pg_temp.mid(17)), 'D2 ALLOW a Deployment editor (super admin) deletes the movement of an approved linked request through gm_delete_movement (#2900 PR 8: the table DELETE is revoked, the entry point is the path)');
reset role;
select is(pg_temp.rq(17), 'approved|false|false', 'D2 ALLOW: the movement is gone and the FK cleared the link');
-- D2 service keys: named = that user; the system is untouched
set local role service_role;
select pg_temp.as_named('a7a7a7a7-0000-4000-8000-0000000000a4');
select throws_ok(pg_temp.bare(18), '42501', 'guard movement: a movement posted for a guard request can only be deleted by a Deployment editor, or by the cancel / undo of its request', 'D2 DENY a service key naming the restricted admin bare-deletes the movement of an approved linked request');
select pg_temp.as_named('a7a7a7a7-0000-4000-8000-0000000000c1');
select throws_ok(pg_temp.bare(18), '42501', 'guard movement: not allowed', 'D2 DENY a service key naming a supervisor deletes a movement (service_role bypasses "gmv: admin delete"; the trigger restates it)');
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select lives_ok(pg_temp.bare(19), 'D2 ALLOW service_role without a sub deletes the movement of an approved linked request (the system)');
reset role;
select set_config('request.jwt.claims', '', true);
select lives_ok(pg_temp.bare(20), 'D2 ALLOW the owner connection deletes the movement of an approved linked request');
select is(pg_temp.rq(18) || ' ; ' || pg_temp.rq(19) || ' ; ' || pg_temp.rq(20), 'approved|true|true ; approved|false|false ; approved|false|false', 'D2: the refused service-key deletes left request 18 linked; the allowed ones removed 19 and 20');

-- R1: the restore RPC refuses a caller who is no active Deployment editor BEFORE it writes the guard, and an actor / role the caller sends (they are derived)
set local role authenticated;
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000c1');
insert into t_r values ('r1_sup', pg_temp.rvx(21, 'pending', pg_temp.upd_cancel(), pg_temp.aud()));
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a3');
insert into t_r values ('r1_ina', pg_temp.rvx(22, 'pending', pg_temp.upd_cancel(), pg_temp.aud()));
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a2');
insert into t_r values ('r1_act', pg_temp.rvx(23, 'pending', pg_temp.upd_cancel(), pg_temp.aud_by('a7a7a7a7-0000-4000-8000-0000000000a1', 'admin')));
reset role;
select is((select reply->>'sqlstate' from t_r where k = 'r1_sup') || ' ' || pg_temp.st(21) || ' / ' || pg_temp.rq(21) || ' / ' || pg_temp.aud_rows(21)::text, '42501 on_sick_leave|host / pending|false|true / 0',
          'R1 DENY the supervisor who owns an unmaterialized pending request cancels it through the restore RPC: 42501, the guard was not restored, the request and its audit count unchanged');
select is((select reply->>'sqlstate' from t_r where k = 'r1_ina') || ' ' || pg_temp.st(22) || ' / ' || pg_temp.rq(22) || ' / ' || pg_temp.aud_rows(22)::text, '42501 on_sick_leave|host / pending|false|true / 0',
          'R1 DENY an inactive editor: 42501, nothing written');
select is((select reply->>'sqlstate' from t_r where k = 'r1_act') || ' ' || pg_temp.st(23) || ' / ' || pg_temp.rq(23) || ' / ' || pg_temp.aud_rows(23)::text, '22023 on_sick_leave|host / pending|false|true / 0',
          'R1 DENY the editor sends another user''s actor_id in p_audit: 22023 (the actor is derived, never sent; it was 42501 from the audit check), nothing written');

-- R2: the same call for a Deployment editor restores everything; a restricted admin (a session or a named key) and the system are refused by the Deployment-edit gate (42501), nothing written (#3151)
-- #2900 PR 4: service_role has no EXECUTE on the restore RPC (a key never passes the gate), so the named-key and system cases are refused 42501 by the grant; the editor's call is a real session
set local role service_role;
select pg_temp.as_named('a7a7a7a7-0000-4000-8000-0000000000a4');
insert into t_r values ('r2_rst', pg_temp.rvx(24, 'approved', pg_temp.upd_cancel(), pg_temp.aud()));
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into t_r values ('r2_sys', pg_temp.rvx(26, 'approved', pg_temp.upd_cancel(), pg_temp.aud()));
reset role;
set local role authenticated;
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a2');
insert into t_r values ('r2_adm', pg_temp.rvx(25, 'approved', pg_temp.upd_cancel(), pg_temp.aud()));
reset role;
select is((select reply->>'sqlstate' from t_r where k = 'r2_rst'), '42501', 'R2 DENY a service key naming the restricted admin calls the restore RPC: 42501 (service_role has no EXECUTE now; it used to reach the Deployment-edit gate)');
select is(pg_temp.st(24) || ' / ' || pg_temp.rq(24) || ' / ' || pg_temp.aud_rows(24)::text, 'on_sick_leave|host / approved|true|true / 0', 'R2 DENY: the guard still on leave, the request still approved and linked, the movement present, no audit row');
select is((select reply from t_r where k = 'r2_adm') = jsonb_build_object('status', 'restored', 'restored_status', 'on_duty', 'movement_deleted', pg_temp.mid(25)), true, 'R2 ALLOW the editor''s own session: restored, movement deleted (a key naming the editor is refused by the grant now)');
select is((select reply->>'sqlstate' from t_r where k = 'r2_sys'), '42501', 'R2 DENY service_role without a sub (the system) calls the restore RPC: 42501 (no EXECUTE, and no user to pass the Deployment-edit gate)');
select is(pg_temp.st(25) || ' ; ' || pg_temp.st(26) || ' ; ' || pg_temp.rq(25) || ' ; ' || pg_temp.rq(26), 'on_duty|home ; on_sick_leave|host ; cancelled|false|false ; approved|true|true', 'R2: the editor''s guard is back and its request cancelled; the system''s refused call left its guard on leave and its request approved and linked');
-- a restricted admin's own SESSION (not a key): the same refusal from the gate
select pg_temp.mk(48, 'on_sick_leave', 'approved');
set local role authenticated;
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a4');
insert into t_r values ('r2_rst_sess', pg_temp.rvx(48, 'approved', pg_temp.upd_cancel(), pg_temp.aud()));
reset role;
select is((select reply->>'sqlstate' from t_r where k = 'r2_rst_sess') || ' ' || pg_temp.st(48) || ' / ' || pg_temp.rq(48) || ' / ' || pg_temp.aud_rows(48)::text, '42501 on_sick_leave|host / approved|true|true / 0',
          'R2 DENY a restricted admin''s own session cancels a materialized approved request: 42501, the guard, the request, the movement and the audit untouched (twin: the editor at request 25)');
select set_config('request.jwt.claims', '', true);

-- ===== #2647 PR B round 1 (R1-B1 / B2 / B5 / B6 / B8) ============================================================================
-- 27 / 28 pending + linked (the guard_out undo leftover) · 29 approved + linked · 30 / 31 / 32 B2 · 33 / 34 / 35 B8 · 36 / 37 unlinked pending back-to-duty movements (B6)
select pg_temp.mk(27, 'on_sick_leave', 'pending'); select pg_temp.mk(28, 'on_sick_leave', 'pending'); select pg_temp.mk(29, 'on_sick_leave', 'approved');
select pg_temp.mk(30, 'on_sick_leave', 'approved'); select pg_temp.mk(31, 'on_sick_leave', 'approved'); select pg_temp.mk(32, 'on_sick_leave', 'approved');
select pg_temp.mk(33, 'on_sick_leave', 'approved'); select pg_temp.mk(34, 'on_sick_leave', 'approved'); select pg_temp.mk(35, 'on_sick_leave', 'approved');
insert into public.employees (id, employee_type, status, detachment_id) values (pg_temp.g(36), 'guard', 'on_duty', pg_temp.sid('host')), (pg_temp.g(37), 'guard', 'on_duty', pg_temp.sid('host'));
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by) values
  (pg_temp.mid(36), pg_temp.g(36), pg_temp.sid('host'), 'request_back_to_duty', '2026-11-01', 'pending', 'a7a7a7a7-0000-4000-8000-0000000000a1'),
  (pg_temp.mid(37), pg_temp.g(37), pg_temp.sid('host'), 'request_back_to_duty', '2026-11-01', 'pending', 'a7a7a7a7-0000-4000-8000-0000000000a1');
create function pg_temp.audit_ins(n int) returns text language sql as $f$
  select format('insert into public.guard_request_audit (request_id, from_status, to_status, actor_id, actor_role) values (%L, ''approved'', ''pending'', ''a7a7a7a7-0000-4000-8000-0000000000a4'', ''admin'')', pg_temp.q(n)) $f$;

-- R1-B1: a restricted admin cancels a materialized (approved + linked) request by a direct UPDATE: the movement and the guard would stay posted, and the app's retry says "Already cancelled".
-- Only a Deployment editor, through the restore RPC (cases 1, 25 above), may take that edge.
set local role authenticated;
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a4');
select throws_ok(format($s$ update public.guard_requests set status = 'cancelled', cancelled_at = now(), cancelled_by = 'a7a7a7a7-0000-4000-8000-0000000000a4', cancelled_actor_role = 'admin' where id = %L $s$, pg_temp.q(29)),
  '42501', 'guard request: this change needs Deployment edit access', 'R1-B1 DENY a restricted admin cancels an approved request that links a movement by a direct UPDATE (twin: the editor''s restore RPC cancel at request 25)');
-- R1-B5: the same admin writes its own audit row and then deletes the movement / clears the link in the same transaction: an audit row is not proof that the restore RPC is running
select lives_ok(pg_temp.audit_ins(27), 'R1-B5 fixture: the restricted admin inserts its own approved -> pending audit row for request 27 (the audit policy lets any admin)');
select throws_ok(pg_temp.bare(27), '42501', 'permission denied for table guard_movement_reports', 'R1-B5 DENY ... and then bare-deletes the movement of that pending linked request in the same transaction (#2900 PR 8: 42501 for the missing DELETE privilege, the movement stays)');
select lives_ok(pg_temp.audit_ins(28), 'R1-B5 fixture: the same own audit row for request 28');
select throws_ok(pg_temp.clr(28), '42501', 'guard request: this change needs Deployment edit access', 'R1-B5 DENY ... and then clears the link of that pending linked request in the same transaction');
reset role;
select is(pg_temp.rq(27) || ' ; ' || pg_temp.rq(28) || ' ; ' || pg_temp.rq(29), 'pending|true|true ; pending|true|true ; approved|true|true', 'R1-B1 / R1-B5: every refused write left the request linked and its movement present, and request 29 approved');

-- R1-B2: the restore RPC derives the guard and, for a transfer, the store from the request it cancels: a guard or store key in p_update is refused (22023) before anything is written
set local role authenticated;
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a1');
insert into t_r values
  ('b2_guard', pg_temp.rvx(30, 'approved', pg_temp.upd_cancel() || jsonb_build_object('subject_guard_id', pg_temp.g(31)), pg_temp.aud())),
  ('b2_det',   pg_temp.rvx(32, 'approved', pg_temp.upd_cancel() || jsonb_build_object('detachment_id', pg_temp.sid('host')), pg_temp.aud()));
reset role;
select is((select reply->>'sqlstate' from t_r where k = 'b2_guard') || ' ' || pg_temp.st(31) || ' / ' || pg_temp.st(30) || ' / ' || pg_temp.rq(30) || ' / ' || pg_temp.aud_rows(30)::text, '22023 on_sick_leave|host / on_sick_leave|host / approved|true|true / 0',
          'R1-B2 DENY a guard key naming guard 31 on the request of guard 30 (the guard is derived, not sent): 22023 before anything was written (twin: the matching call at R2)');
select is((select reply->>'sqlstate' from t_r where k = 'b2_det') || ' ' || pg_temp.st(32) || ' / ' || pg_temp.rq(32) || ' / ' || pg_temp.aud_rows(32)::text, '22023 on_sick_leave|host / approved|true|true / 0',
          'R1-B2 DENY a store key on a transfer restore (the store is derived from the request): 22023 before anything was written');

-- R1-B8: the restore RPC refuses an audit row the audit insert policy would refuse, for a caller that bypasses RLS (a named service key), before it writes
-- #2900 PR 4: the audit actor and role are derived (auth.uid(), the request's filer test): a sent key is 22023; the reserved wording is still 42501
set local role authenticated;
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a1');
insert into t_r values
  ('b8_cron', pg_temp.rvx(33, 'approved', pg_temp.upd_cancel(), pg_temp.aud_by('a7a7a7a7-0000-4000-8000-0000000000a1', 'cron'))),
  ('b8_rsv',  pg_temp.rvx(34, 'approved', pg_temp.upd_cancel(), jsonb_build_object('reason', 'materialization blocked: x'))),
  ('b8_sup',  pg_temp.rvx(35, 'approved', pg_temp.upd_cancel(), pg_temp.aud_by('a7a7a7a7-0000-4000-8000-0000000000a1', 'supervisor')));
reset role;
select is((select reply->>'sqlstate' from t_r where k = 'b8_cron') || ' ' || pg_temp.st(33) || ' / ' || pg_temp.rq(33) || ' / ' || pg_temp.aud_rows(33)::text, '22023 on_sick_leave|host / approved|true|true / 0',
          'R1-B8 DENY the editor sends actor_role cron: 22023 (the role is derived, never sent; it was 42501 from the audit check), nothing written (twin: the admin row at R2)');
select is((select reply->>'sqlstate' from t_r where k = 'b8_rsv') || ' ' || pg_temp.st(34) || ' / ' || pg_temp.rq(34) || ' / ' || pg_temp.aud_rows(34)::text, '42501 on_sick_leave|host / approved|true|true / 0',
          'R1-B8 DENY ... with the reserved materialization wording as the reason');
select is((select reply->>'sqlstate' from t_r where k = 'b8_sup') || ' ' || pg_temp.st(35) || ' / ' || pg_temp.rq(35) || ' / ' || pg_temp.aud_rows(35)::text, '22023 on_sick_leave|host / approved|true|true / 0',
          'R1-B8 DENY ... with a supervisor audit role sent for a request the caller did not file: 22023, the derived role is admin');

-- R1-B6: "gmv: rbtd delete needs deployment edit" (RESTRICTIVE, authenticated) restated for a caller that bypasses RLS: only a Deployment editor deletes a back-to-duty movement
set local role service_role;
select pg_temp.as_named('a7a7a7a7-0000-4000-8000-0000000000a4');
select throws_ok(format('delete from public.guard_movement_reports where id = %L', pg_temp.mid(36)), '42501', 'guard movement: a back-to-duty request can only be deleted by a Deployment editor', 'R1-B6 DENY a service key naming a restricted admin deletes an unlinked back-to-duty request');
select pg_temp.as_named('a7a7a7a7-0000-4000-8000-0000000000a2');
select lives_ok(format('delete from public.guard_movement_reports where id = %L', pg_temp.mid(37)), 'R1-B6 ALLOW twin: a service key naming the editor deletes an unlinked back-to-duty request');
reset role;
select is((select count(*)::text from public.guard_movement_reports where id = pg_temp.mid(36)) || ' ' || (select count(*)::text from public.guard_movement_reports where id = pg_temp.mid(37)), '1 0', 'R1-B6: the refused delete left movement 36, the allowed one removed 37');
select set_config('request.jwt.claims', '', true);

-- R7-B1: "gmv: admin delete needs deployment edit" (RESTRICTIVE, authenticated) covers EVERY movement type; restated for a caller that bypasses RLS, an UNLINKED ordinary movement is deleted only by a Deployment editor too
-- 49 / 50: an ordinary (assignment_order) movement no request links
select pg_temp.mk(49, 'on_sick_leave', 'pending', 'transfer', 'home', false); select pg_temp.mk(50, 'on_sick_leave', 'pending', 'transfer', 'home', false);
set local role service_role;
select pg_temp.as_named('a7a7a7a7-0000-4000-8000-0000000000a1');
select lives_ok(pg_temp.bare(49), 'R7-B1 ALLOW twin: a service key naming a Deployment editor deletes an unlinked ordinary movement');
select pg_temp.as_named('a7a7a7a7-0000-4000-8000-0000000000a4');
select throws_ok(pg_temp.bare(50), '42501', 'guard movement: a movement can only be deleted by a Deployment editor', 'R7-B1 DENY a service key naming the restricted admin deletes an unlinked ordinary movement');
reset role;
select is((select count(*)::text from public.guard_movement_reports where id = pg_temp.mid(49)) || ' ' || (select count(*)::text from public.guard_movement_reports where id = pg_temp.mid(50)), '0 1', 'R7-B1: the editor''s delete removed movement 49, the refused one left movement 50');
select set_config('request.jwt.claims', '', true);

-- ===== #2647 PR B round 2 (R2-B1 / B2 / B4) ======================================================================================
-- 38 transfer · 39 / 40 vacation leave (approved + linked) · 41 vacation leave, pending, NOT linked · 42 transfer approved + linked · 43 transfer pending + linked
select pg_temp.mk(38, 'on_sick_leave', 'approved'); select pg_temp.mk(39, 'on_sick_leave', 'approved', 'vacation_leave'); select pg_temp.mk(40, 'on_sick_leave', 'approved', 'vacation_leave');
select pg_temp.mk(41, 'on_sick_leave', 'pending', 'vacation_leave', 'home', false); select pg_temp.mk(42, 'on_sick_leave', 'approved'); select pg_temp.mk(43, 'on_sick_leave', 'pending');
-- the restore RPC for request p_rq (the guard is the request's own) with the store p_det and the flag p_given the caller chose, cancelling from p_from
create function pg_temp.rvg(p_rq int, p_from text) returns jsonb language plpgsql as $f$
begin
  return public.gm_revert_request_bound(pg_temp.q(p_rq), p_from, pg_temp.upd_cancel(), pg_temp.aud(), false, p_expected_movement_id => pg_temp.mid(p_rq), p_expected_restore_det => (select case when r2.request_type = 'transfer' then r2.detachment_id end from public.guard_requests r2 where r2.id = pg_temp.q(p_rq)));
exception when others then
  return jsonb_build_object('sqlstate', sqlstate);
end $f$;

set local role authenticated;
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a1');
insert into t_r values
  ('r2b1_tr',  pg_temp.rvg(38, 'approved')),
  ('r2b1_nt',  pg_temp.rvg(39, 'approved')),
  ('r2b1_ok',  pg_temp.rvg(40, 'approved')),
  ('r2b2_unl', pg_temp.rvg(41, 'pending')),
  ('r2b4_ok',  pg_temp.rvg(43, 'pending'));
reset role;
select is((select reply->>'status' from t_r where k = 'r2b1_tr') || ' ' || pg_temp.st(38) || ' / ' || pg_temp.rq(38) || ' / ' || pg_temp.aud_rows(38)::text, 'restored on_duty|home / cancelled|false|false / 1',
          'R2-B1 (changed: the flag and the store are no longer sent) a transfer is restored to the request''s own store, derived by the function, with no way to restore it with the flag off (twin: R2 above)');
select is((select reply->>'status' from t_r where k = 'r2b1_nt') || ' ' || pg_temp.st(39) || ' / ' || pg_temp.rq(39) || ' / ' || pg_temp.aud_rows(39)::text, 'restored on_duty|host / cancelled|false|false / 1',
          'R2-B1 (changed: the flag and the store are no longer sent) a non-transfer restores the status only: the guard stays at its store, no unrelated store can be sent');
select is((select reply->>'status' from t_r where k = 'r2b1_ok') || ' ' || pg_temp.rq(40) || ' / ' || pg_temp.aud_rows(40)::text, 'restored cancelled|false|false / 1',
          'R2-B1 ALLOW twin: a non-transfer restored the way the app sends it (no store, flag off) restores, cancels and removes its movement');
-- R2-B2: the restore is only for a request that took the guard off duty (it links its movement): an unlinked pending leave request cannot put a guard back on duty
select is((select reply from t_r where k = 'r2b2_unl') = jsonb_build_object('status', 'conflict', 'reason', 'request_state'), true, 'R2-B2 DENY a named editor restores an unlinked pending leave request: conflict request_state');
select is(pg_temp.st(41) || ' / ' || pg_temp.rq(41) || ' / ' || pg_temp.aud_rows(41)::text, 'on_sick_leave|host / pending|false|true / 0', 'R2-B2: ... the guard still on leave, the request still pending, no audit row (twin: the linked restores at R2)');
-- R2-B4: undo the approval of a linked transfer (allowed), then cancel the pending request with valid stamps: only the restore RPC takes a LINKED request out of the open states
set local role authenticated;
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a4');
select throws_ok(format($$ update public.guard_requests set status = 'pending' where id = %L $$, pg_temp.q(42)), '42501', 'guard request: an approved request whose movement is in force cannot be moved off approved directly; use Cancel / Undo approval',
  'R2-B4 fixture (changed by #3315): a restricted admin''s status-only un-approve of a linked transfer is refused; the linked PENDING request the deny below needs is written by the owner');
reset role;
update public.guard_requests set status = 'pending' where id = pg_temp.q(42);
set local role authenticated;
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a4');
select throws_ok(format($$ update public.guard_requests set status = 'cancelled', cancelled_at = now(), cancelled_by = 'a7a7a7a7-0000-4000-8000-0000000000a4', cancelled_actor_role = 'admin' where id = %L $$, pg_temp.q(42)),
  '42501', 'guard request: this change needs Deployment edit access', 'R2-B4 DENY ... then cancels the pending, still linked request by a direct UPDATE with valid stamps (twin: the restore RPC at request 43)');
reset role;
select is(pg_temp.rq(42), 'pending|true|true', 'R2-B4: the refused cancel left the request pending and linked, its movement present');
select is((select reply->>'status' from t_r where k = 'r2b4_ok') || ' ' || pg_temp.rq(43), 'restored cancelled|false|false', 'R2-B4 ALLOW twin: the restore RPC cancels a linked PENDING request, restores the guard and removes the movement');
select set_config('request.jwt.claims', '', true);

-- ===== #2647 PR B round 3 (R3-B1 / R3-B2) ========================================================================================
-- R3-B1: cancel -> re-approve -> re-post lands between the app's read and the restore's lock; the restore must act on the movement the caller read (the cancelled posting A), never the
-- request's CURRENT link B (a stale restore would delete the new posting). A single session shows the race by its precondition: the request already links B when the call (expecting A) arrives.
-- 44: request linked to movement B, the caller expects A (the old posting) · 45: the allow twin, the caller expects the movement the request links
-- R3-B2: the supervisor audit row is authorized by the request's filer; a Deployment editor changing the filer between the unlocked read and the locked UPDATE must refuse the restore.
-- 46: the request's filer changes while the guard is being restored (a test trigger on the guard's row stands in for the editor's concurrent write) · 47: the same call with no change
select pg_temp.mk(44, 'on_sick_leave', 'approved'); select pg_temp.mk(45, 'on_sick_leave', 'approved');
select pg_temp.mk(46, 'on_sick_leave', 'approved'); select pg_temp.mk(47, 'on_sick_leave', 'approved');
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, applied_to_status, prior_status)
values ('b7b7b7b7-0000-4000-8000-000000000944', pg_temp.g(44), pg_temp.sid('host'), 'assignment_order', '2026-11-02', 'acknowledged', 'a7a7a7a7-0000-4000-8000-0000000000a1', true, 'on_duty');
update public.guard_requests set materialized_movement_id = 'b7b7b7b7-0000-4000-8000-000000000944' where id = pg_temp.q(44);
update public.guard_requests set filing_supervisor_id = 'a7a7a7a7-0000-4000-8000-0000000000a1' where id in (pg_temp.q(46), pg_temp.q(47));
create function public.pgtap_r3b2_flip() returns trigger language plpgsql security definer set search_path = '' as $f$
begin
  update public.guard_requests set filing_supervisor_id = 'a7a7a7a7-0000-4000-8000-0000000000c1' where id = 'f7f7f7f7-0000-4000-8000-000000000146';
  return new;
end $f$;
create trigger pgtap_r3b2_flip before update on public.employees for each row when (new.id = 'e7e7e7e7-0000-4000-8000-000000000146') execute function public.pgtap_r3b2_flip();

-- the supervisor audit role is derived now: a1 is the request's filer here (requests 46 / 47), so the row is the supervisor row without the caller sending it
set local role authenticated;
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a1');
insert into t_r values
  ('r3b1_stale', pg_temp.rvg(44, 'approved')),
  ('r3b1_ok',    pg_temp.rvg(45, 'approved')),
  ('r3b2_flip',  pg_temp.rvx(46, 'approved', pg_temp.upd_cancel(), pg_temp.aud())),
  ('r3b2_ok',    pg_temp.rvx(47, 'approved', pg_temp.upd_cancel(), pg_temp.aud()));
reset role;
select is((select reply from t_r where k = 'r3b1_stale') = jsonb_build_object('status', 'conflict', 'reason', 'request_state'), true,
          'R3-B1 DENY a restore expecting the cancelled movement A while the request now links the new movement B: conflict request_state');
select is(pg_temp.st(44) || ' / ' || pg_temp.aud_rows(44)::text || ' / ' || (select (r.materialized_movement_id = 'b7b7b7b7-0000-4000-8000-000000000944')::text from public.guard_requests r where r.id = pg_temp.q(44))
          || ' / ' || exists (select 1 from public.guard_movement_reports m where m.id = 'b7b7b7b7-0000-4000-8000-000000000944')::text || ' / ' || (select r.status from public.guard_requests r where r.id = pg_temp.q(44)),
          'on_sick_leave|host / 0 / true / true / approved', 'R3-B1: ... the guard still on leave, no audit row, the request still approved and linked to B, movement B intact (twin: request 45)');
select is((select reply from t_r where k = 'r3b1_ok') = jsonb_build_object('status', 'restored', 'restored_status', 'on_duty', 'movement_deleted', pg_temp.mid(45)), true,
          'R3-B1 ALLOW twin: the caller expects the movement the request links: restored, that movement deleted');
select is(pg_temp.st(45) || ' / ' || pg_temp.rq(45) || ' / ' || pg_temp.aud_rows(45)::text, 'on_duty|home / cancelled|false|false / 1', 'R3-B1 ALLOW: ... the guard is back, the request cancelled, one audit row');
select is((select reply from t_r where k = 'r3b2_flip') = jsonb_build_object('status', 'conflict', 'reason', 'request_state'), true,
          'R3-B2 DENY the request''s filer changes after the unlocked supervisor-role check: the restore is refused, conflict request_state');
select is(pg_temp.st(46) || ' / ' || pg_temp.rq(46) || ' / ' || pg_temp.aud_rows(46)::text || ' / ' || (select r.filing_supervisor_id::text from public.guard_requests r where r.id = pg_temp.q(46)),
          'on_sick_leave|host / approved|true|true / 0 / a7a7a7a7-0000-4000-8000-0000000000a1', 'R3-B2: ... the restore rolled back: the guard on leave, the request approved and linked, no audit row (twin: request 47)');
select is((select reply from t_r where k = 'r3b2_ok') = jsonb_build_object('status', 'restored', 'restored_status', 'on_duty', 'movement_deleted', pg_temp.mid(47)), true,
          'R3-B2 ALLOW twin: the filer unchanged, a supervisor audit row for the request''s own filer restores');
select is(pg_temp.st(47) || ' / ' || pg_temp.rq(47) || ' / ' || pg_temp.aud_rows(47)::text, 'on_duty|home / cancelled|false|false / 1', 'R3-B2 ALLOW: ... the guard is back, the request cancelled, one audit row');
drop trigger pgtap_r3b2_flip on public.employees;
select set_config('request.jwt.claims', '', true);

-- ===== the FK is cleared by the function, not only by ON DELETE SET NULL ======================================================
-- (the function's own UPDATE: a request whose movement was deleted by the function must read NULL even if the FK action were removed)
select is((select count(*)::int from public.guard_requests where id in (pg_temp.q(1), pg_temp.q(2), pg_temp.q(4), pg_temp.q(9)) and materialized_movement_id is not null), 0,
          'every successfully reverted request has its materialized_movement_id cleared');

-- ===== text tripwire =========================================================================================================
create temp table t_def as select lower(pg_get_functiondef(to_regprocedure('public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid)'))) as d;
select ok((select strpos(d, 'delete from public.guard_movement_reports') > strpos(d, 'insert into public.guard_request_audit') from t_def),
          'the movement delete comes after the request UPDATE and its audit row, inside the same function');
select ok((select strpos(d, 'materialized_movement_id = null') > strpos(d, 'delete from public.guard_movement_reports') from t_def),
          'the link clear is written by the function, after the delete');
select ok((select strpos(d, 'delete from public.guard_movement_reports') < strpos(d, 'exception when sqlstate') from t_def),
          'the delete is inside the nested block: a lost request race (GM001) rolls the delete back too');
select ok((select strpos(d, 'security definer') > 0 from t_def), 'SECURITY DEFINER (changed from INVOKER: the function derives everything and checks Deployment edit itself)');
select is((select strpos(d, '40001') from t_def), 0, 'no hand-raised 40001');

-- ===== no other writer got the delete ========================================================================================
select is((select count(*)::int from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = 'gm_revert_request_restoring_guard'), 1, 'exactly one gm_revert_request_restoring_guard overload');
select is((select count(*)::int from public.guard_movement_audit a where a.op = 'delete' and a.movement_id in (pg_temp.mid(3), pg_temp.mid(5), pg_temp.mid(6), pg_temp.mid(7), pg_temp.mid(8))), 0,
          'no delete audit rows for the refused, guard_out, stale, denied and failed cases');

select * from finish();
rollback;
