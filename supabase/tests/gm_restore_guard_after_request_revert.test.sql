-- Proof for the Guard Request restore (issue #1778, PR 3a, Design 13; migration 20261111210000_gm_closed_store_conflict.sql), executed as the
-- REAL session roles (`set local role` + request.jwt.claims) on the replayed schema. Run by `supabase test db`.
--
-- Under test: public.gm_restore_guard_after_request_revert(p_guard_id uuid, p_restore_det uuid, p_restore_det_given boolean,
-- p_unassign_if_store_closed boolean default false) RETURNS jsonb, SECURITY INVOKER. Cancel / undo-approval of a materialized Guard Request
-- puts the guard back to on_duty (and, for a transfer, back on the requester's home store `p_restore_det`, p_restore_det_given = true; a
-- non-transfer request restores the status only and keeps the guard's own store). It locks the guard's employees row, asks
-- gm_closed_store_conflict(cur status, cur store, 'on_duty', new store), and either refuses (nothing written), or writes status + store
-- (store NULL when the flag was honored). Replies: {status:'restored'[, store_closed_unassigned]} or {status:'conflict',
-- reason:'store_closed', detachment_id, detachment_name, end_date}, or {status:'guard_out', current_status} (R1-F2: the guard is permanently out, nothing written; answered BEFORE the closed-store question, R2-F3). The movement delete and the request-link clear stay in TypeScript.
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(25);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('a7a7a7a7-0000-4000-8000-0000000000a1', 'pgtap-rst-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000b1', 'pgtap-rst-guard@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000c1', 'pgtap-rst-super@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'],      status = 'active' where id = 'a7a7a7a7-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['guard'],      status = 'active' where id = 'a7a7a7a7-0000-4000-8000-0000000000b1';
update public.profiles set roles = array['supervisor'], status = 'active' where id = 'a7a7a7a7-0000-4000-8000-0000000000c1';

insert into public.clients (id, name) values ('c7c7c7c7-0000-4000-8000-000000000001', 'pgTAP RST Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d7d7d7d7-0000-4000-8000-000000000001', 'pgTAP RST Host', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01'),
  ('d7d7d7d7-0000-4000-8000-000000000002', 'pgTAP RST Home', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01');
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date)   -- the normal DATED path
values ('d7d7d7d7-0000-4000-8000-000000000003', 'pgTAP RST Closed', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001',
        '2025-01-01', 'terminated', '2026-10-31');

create function pg_temp.g(n int) returns uuid language sql immutable as $f$ select ('e7e7e7e7-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.sid(p text) returns uuid language sql immutable as $f$
  select case p when 'host' then 'd7d7d7d7-0000-4000-8000-000000000001'::uuid when 'home' then 'd7d7d7d7-0000-4000-8000-000000000002'::uuid
                when 'closed' then 'd7d7d7d7-0000-4000-8000-000000000003'::uuid end
$f$;
create function pg_temp.mk(n int, p_status text, p_store text) returns void language sql as $f$
  insert into public.employees (id, employee_type, status, detachment_id) values (pg_temp.g(n), 'guard', p_status, pg_temp.sid(p_store))
$f$;
-- the RPC, wrapped so a raise shows as a value ({"sqlstate": ...}) and rolls back its own writes
create function pg_temp.rs(n int, p_det text, p_given boolean, p_flag boolean default false) returns jsonb language plpgsql as $f$
begin
  return public.gm_restore_guard_after_request_revert(pg_temp.g(n), pg_temp.sid(p_det), p_given, p_flag);
exception when others then
  return jsonb_build_object('sqlstate', sqlstate);
end $f$;
create function pg_temp.st(n int) returns text language sql as $f$   -- 'status|store label'
  select e.status || '|' || coalesce(case e.detachment_id when 'd7d7d7d7-0000-4000-8000-000000000001' then 'host'
                                                          when 'd7d7d7d7-0000-4000-8000-000000000002' then 'home'
                                                          when 'd7d7d7d7-0000-4000-8000-000000000003' then 'closed' end, '-')
    from public.employees e where e.id = pg_temp.g(n)
$f$;
create function pg_temp.as_user(p_sub text) returns void language sql as $f$
  select set_config('request.jwt.claims', '{"sub":"' || p_sub || '","role":"authenticated"}', true)
$f$;
create temp table t_r(k text primary key, reply jsonb);
grant all on t_r to authenticated;

-- ===== shape and grants ====================================================================================================
select has_function('public', 'gm_restore_guard_after_request_revert', array['uuid', 'uuid', 'boolean', 'boolean'], 'the RPC exists');
select is((select prosecdef from pg_proc where oid = to_regprocedure('public.gm_restore_guard_after_request_revert(uuid, uuid, boolean, boolean)')),
          false, 'it is SECURITY INVOKER (RLS of the caller decides)');
select ok((select 'search_path=public, pg_temp' = any (p.proconfig) and 'lock_timeout=5s' = any (p.proconfig)
             from pg_proc p where p.oid = to_regprocedure('public.gm_restore_guard_after_request_revert(uuid, uuid, boolean, boolean)')),
          'proconfig pins search_path = public, pg_temp and lock_timeout = 5s (h33)');
select is(has_function_privilege('anon', to_regprocedure('public.gm_restore_guard_after_request_revert(uuid, uuid, boolean, boolean)'), 'EXECUTE'), false, 'anon cannot execute');
select is(has_function_privilege('authenticated', to_regprocedure('public.gm_restore_guard_after_request_revert(uuid, uuid, boolean, boolean)'), 'EXECUTE'), true, 'authenticated can execute');
select is(has_function_privilege('service_role', to_regprocedure('public.gm_restore_guard_after_request_revert(uuid, uuid, boolean, boolean)'), 'EXECUTE'), true, 'service_role can execute');
select is((select count(*)::int from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
            where p.oid = to_regprocedure('public.gm_restore_guard_after_request_revert(uuid, uuid, boolean, boolean)') and a.grantee = 0),
          0, 'PUBLIC has no EXECUTE');

-- ===== fixtures per case ===================================================================================================
select pg_temp.mk(1, 'on_sick_leave', 'host');   -- transfer cancel, home store closed: refused
select pg_temp.mk(2, 'on_sick_leave', 'host');   -- transfer cancel, home store open: restored
select pg_temp.mk(3, 'on_sick_leave', 'host');   -- transfer cancel, home store closed + flag: restored without a store
select pg_temp.mk(4, 'resigned', 'closed');     -- NON-transfer, LEGACY permanent-out row still on a closed store (built by INSERT: the lifecycle trigger is AFTER UPDATE only): guard_out, not a closed-store prompt (R2-F3)
select pg_temp.mk(5, 'on_sick_leave', 'closed'); -- NON-transfer, active guard merely sitting on a closed store: status only, not "newly"
select pg_temp.mk(6, 'on_sick_leave', 'host');   -- denied roles
select pg_temp.mk(7, 'resigned', null);          -- R1-F2: resigned meanwhile, no store: never revived (transfer cancel naming an open home store)
select pg_temp.mk(8, 'dismissed', 'closed');     -- R1-F2: legacy dismissed row on a closed store WITH the confirm flag: still never revived
select pg_temp.mk(9, 'resigned', null);          -- R2-F3: resigned (store cleared) after a transfer was materialized, home store since closed; transfer cancel names the closed home

-- ===== admin ===============================================================================================================
set local role authenticated;
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a1');
insert into t_r values
  ('closed', pg_temp.rs(1, 'closed', true)),
  ('open',   pg_temp.rs(2, 'home', true)),
  ('flag',   pg_temp.rs(3, 'closed', true, true)),
  ('legacy', pg_temp.rs(4, null, false)),
  ('sitting', pg_temp.rs(5, null, false)),
  ('out',     pg_temp.rs(7, 'home', true)),
  ('out_flag', pg_temp.rs(8, null, false, true)),
  ('out_closed_home', pg_temp.rs(9, 'closed', true));
reset role;

select is((select reply from t_r where k = 'closed'),
          jsonb_build_object('status', 'conflict', 'reason', 'store_closed', 'detachment_id', 'd7d7d7d7-0000-4000-8000-000000000003'::uuid,
                             'detachment_name', 'pgTAP RST Closed', 'end_date', to_jsonb('2026-10-31'::text)),
          'transfer cancel whose home store is closed: refused with the store named');
select is(pg_temp.st(1), 'on_sick_leave|host', 'closed home refusal: the guard is untouched (status and store)');
select is((select reply from t_r where k = 'open'), '{"status":"restored"}'::jsonb, 'transfer cancel, open home store: restored');
select is(pg_temp.st(2), 'on_duty|home', 'open home: status on_duty and the store restored to the requester''s home');
select is((select reply from t_r where k = 'flag'),
          jsonb_build_object('status', 'restored', 'store_closed_unassigned', 'd7d7d7d7-0000-4000-8000-000000000003'::uuid),
          'confirmed restore onto a closed home store: restored, naming the store it unassigned from');
select is(pg_temp.st(3), 'on_duty|-', 'confirmed restore: on_duty with NO store');
select is((select reply from t_r where k = 'legacy'), jsonb_build_object('status', 'guard_out', 'current_status', 'resigned'),
          'non-transfer request, legacy permanent-out guard still on a closed store: guard_out, NOT a closed-store prompt (R2-F3: nothing to confirm)');
select is(pg_temp.st(4), 'resigned|closed', 'legacy guard_out: the guard stays resigned, nothing written');
select is(((select reply from t_r where k = 'sitting')->>'status') || ' ' || pg_temp.st(5), 'restored on_duty|closed',
          'non-transfer request, active guard already on the closed store: status only, the store is kept (not "newly")');

-- ===== a permanently-out guard is never revived (R1-F2) ===================================================================
select is((select reply from t_r where k = 'out'), jsonb_build_object('status', 'guard_out', 'current_status', 'resigned'),
          'guard resigned since the request was approved: guard_out, nothing written');
select is(pg_temp.st(7), 'resigned|-', 'guard_out: still resigned with no store (not revived to on_duty)');
select is((select reply from t_r where k = 'out_flag'), jsonb_build_object('status', 'guard_out', 'current_status', 'dismissed'),
          'legacy dismissed guard on a closed store, confirm flag set: guard_out, never restored without a store');
select is(pg_temp.st(8), 'dismissed|closed', 'guard_out with the flag: nothing written');
select is((select reply from t_r where k = 'out_closed_home'), jsonb_build_object('status', 'guard_out', 'current_status', 'resigned'),
          'R2-F3: resigned guard, transfer cancelled with the home store closed: guard_out (no confirm is asked for a restore that restores nobody)');
select is(pg_temp.st(9), 'resigned|-', 'R2-F3: nothing written');

-- ===== denied roles: nothing written =======================================================================================
set local role authenticated;
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000c1');
insert into t_r values ('sup', pg_temp.rs(6, 'home', true));
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000b1');
insert into t_r values ('guard', pg_temp.rs(6, 'home', true));
reset role;
select is((select reply from t_r where k = 'sup'), '{"sqlstate":"P0002"}'::jsonb, 'supervisor: refused at the guard row lock (employees UPDATE is admin-tier only)');
select is((select reply from t_r where k = 'guard'), '{"sqlstate":"P0002"}'::jsonb, 'guard-role user: refused at the guard row lock');
select is(pg_temp.st(6), 'on_sick_leave|host', 'denied roles: nothing written');

select * from finish();
rollback;
