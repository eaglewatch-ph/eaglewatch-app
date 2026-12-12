-- Proof for the closed-store refusal on the two AWOL-Unverified writers (PR 3b-1, task B10; migration
-- 20261128100100_closed_store_request_awol_dmc.sql; plan docs/superpowers/plans/2026-11-11-revert-closed-store-guard.md, B10). Run by
-- `supabase test db` on the replayed schema. Both functions are SECURITY DEFINER with EXECUTE for service_role only, so the proofs run as the
-- privileged connection and, for the grants, as the real roles.
--
--   revert_awol_unverified(p_movement_id) -> boolean: undoes an auto-filed AWOL flip (restores prior_status / prior_detachment_id and deletes
--     the movement). NEW: employee row locked FIRST, then the movement; if the restore would NEWLY put the guard on a closed store it raises
--     P0001 'revert_awol_unverified: the old store has closed' with NOTHING written (false still means "not applicable").
--   apply_awol_unverified(p_guard_id, p_source_movement_id) -> uuid: flips a lapsed leave to awol_unverified. NEW: the same helper call
--     (cur_status, cur_det, 'awol_unverified', cur_det) right after the employee lock; a legacy permanent-out row on a closed store raises
--     P0001 'apply_awol_unverified: the store has closed' with nothing written; an ACTIVE guard on a closed store is still flagged.
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(32);

insert into auth.users (id, email, aud, role) values ('b7b7b7b7-0000-4000-8000-0000000000a1', 'pgtap-awol-admin@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active' where id = 'b7b7b7b7-0000-4000-8000-0000000000a1';
insert into public.clients (id, name) values ('b7b7b7b7-0000-4000-8000-0000000000c1', 'pgTAP AWOL Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('b7b7b7b7-0000-4000-8000-000000000001', 'pgTAP AWOL Open',  'NCR', 'Pgtap City', 'b7b7b7b7-0000-4000-8000-0000000000c1', '2025-01-01'),
  ('b7b7b7b7-0000-4000-8000-000000000002', 'pgTAP AWOL Other', 'NCR', 'Pgtap City', 'b7b7b7b7-0000-4000-8000-0000000000c1', '2025-01-01');
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date) values
  ('b7b7b7b7-0000-4000-8000-000000000003', 'pgTAP AWOL Closed', 'NCR', 'Pgtap City', 'b7b7b7b7-0000-4000-8000-0000000000c1', '2025-01-01', 'terminated', '2026-10-31');

create function pg_temp.sid(p text) returns uuid language sql immutable as $f$
  select case p when 'open'   then 'b7b7b7b7-0000-4000-8000-000000000001'::uuid when 'other' then 'b7b7b7b7-0000-4000-8000-000000000002'::uuid
                when 'closed' then 'b7b7b7b7-0000-4000-8000-000000000003'::uuid end
$f$;
create function pg_temp.g(n int) returns uuid language sql immutable as $f$ select ('e7e7e7e7-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.m(n int) returns uuid language sql immutable as $f$ select ('f7f7f7f7-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
-- a guard (n) in p_status at p_store
create function pg_temp.mkg(n int, p_status text, p_store text) returns void language sql as $f$
  insert into public.employees (id, employee_type, status, detachment_id) values (pg_temp.g(n), 'guard', p_status, pg_temp.sid(p_store)) $f$;
-- an auto-filed AWOL flip movement for guard n (prior status / store as given)
create function pg_temp.mkm(n int, p_type text, p_prior text, p_prior_store text) returns void language sql as $f$
  insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, expected_return, submitted_by, review_status,
                                             applied_to_status, prior_status, prior_detachment_id, notes)
  values (pg_temp.m(n), pg_temp.g(n), pg_temp.sid('open'), p_type, '2026-11-01', '2026-11-05', 'b7b7b7b7-0000-4000-8000-0000000000a1', 'acknowledged', true,
          p_prior, pg_temp.sid(p_prior_store), 'pgtap awol') $f$;
create function pg_temp.rv(n int) returns jsonb language plpgsql as $f$
begin return jsonb_build_object('r', public.revert_awol_unverified(pg_temp.m(n)));
exception when others then return jsonb_build_object('sqlstate', sqlstate, 'msg', sqlerrm); end $f$;
create function pg_temp.ap(n int) returns jsonb language plpgsql as $f$
declare v uuid;
begin v := public.apply_awol_unverified(pg_temp.g(n), pg_temp.m(n));
  return jsonb_build_object('r', case when v is null then 'null' else 'id' end);
exception when others then return jsonb_build_object('sqlstate', sqlstate, 'msg', sqlerrm); end $f$;
create function pg_temp.st(n int) returns text language sql as $f$   -- 'guard status|store label|movements of the guard'
  select e.status || '|' || coalesce(case e.detachment_id when 'b7b7b7b7-0000-4000-8000-000000000001' then 'open' when 'b7b7b7b7-0000-4000-8000-000000000002' then 'other'
                                                         when 'b7b7b7b7-0000-4000-8000-000000000003' then 'closed' end, '-')
         || '|' || (select count(*) from public.guard_movement_reports m where m.guard_id = e.id)::text
    from public.employees e where e.id = pg_temp.g(n)
$f$;

-- ===== shape and grants (both functions) =============================================================================================
select is((select count(*)::int from pg_proc where oid in (to_regprocedure('public.revert_awol_unverified(uuid)'), to_regprocedure('public.apply_awol_unverified(uuid, uuid)'))
             and prosecdef and 'search_path=public' = any (proconfig)), 2, 'both stay SECURITY DEFINER with search_path = public');
select ok(not has_function_privilege('anon', 'public.revert_awol_unverified(uuid)', 'execute') and not has_function_privilege('authenticated', 'public.revert_awol_unverified(uuid)', 'execute')
          and has_function_privilege('service_role', 'public.revert_awol_unverified(uuid)', 'execute'), 'revert_awol_unverified: service_role only (h28)');
select ok(not has_function_privilege('anon', 'public.apply_awol_unverified(uuid, uuid)', 'execute') and not has_function_privilege('authenticated', 'public.apply_awol_unverified(uuid, uuid)', 'execute')
          and has_function_privilege('service_role', 'public.apply_awol_unverified(uuid, uuid)', 'execute'), 'apply_awol_unverified: service_role only (h28)');
select is((select count(*)::int from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
            where p.oid in (to_regprocedure('public.revert_awol_unverified(uuid)'), to_regprocedure('public.apply_awol_unverified(uuid, uuid)')) and a.grantee = 0), 0,
          'PUBLIC has no EXECUTE on either');
select ok(strpos(pg_get_functiondef('public.revert_awol_unverified(uuid)'::regprocedure), 'FROM employees WHERE id = v_guard FOR UPDATE')
          < strpos(pg_get_functiondef('public.revert_awol_unverified(uuid)'::regprocedure), 'FROM guard_movement_reports WHERE id = p_movement_id FOR UPDATE')
          and strpos(pg_get_functiondef('public.revert_awol_unverified(uuid)'::regprocedure), 'FROM employees WHERE id = v_guard FOR UPDATE') > 0,
          'revert_awol_unverified locks the employee row BEFORE the movement row (employee-first lock order)');

-- ===== revert_awol_unverified ========================================================================================================
select pg_temp.mkg(1, 'awol_unverified', 'other'); select pg_temp.mkm(1, 'awol_unverified', 'on_vacation_leave', 'open');    -- prior store open: reverts
select pg_temp.mkg(2, 'awol_unverified', 'other'); select pg_temp.mkm(2, 'awol_unverified', 'on_vacation_leave', 'closed');  -- prior store CLOSED: refused
select pg_temp.mkg(3, 'awol_unverified', 'closed'); select pg_temp.mkm(3, 'awol_unverified', 'on_vacation_leave', 'closed'); -- already on that closed store: not "newly", reverts
select pg_temp.mkg(4, 'awol_unverified', 'other'); select pg_temp.mkm(4, 'on_vacation_leave', 'on_duty', 'open');            -- not an awol_unverified movement
select pg_temp.mkg(5, 'awol_unverified', 'other'); select pg_temp.mkm(5, 'awol_unverified', null, 'open');                   -- legacy: no prior_status
update public.guard_movement_reports set prior_detachment_id = null where id = pg_temp.m(5);
select pg_temp.mkg(6, 'awol_unverified', 'closed'); select pg_temp.mkm(6, 'awol_unverified', 'on_vacation_leave', 'open');   -- guard sits on a closed store, prior store open: reverts to the open one
select pg_temp.mkg(7, 'awol_unverified', 'closed');                                                                         -- prior_detachment_id NULL: keeps the current (closed) store
select pg_temp.mkm(7, 'awol_unverified', 'on_vacation_leave', 'open'); update public.guard_movement_reports set prior_detachment_id = null where id = pg_temp.m(7);

select is(pg_temp.rv(1), jsonb_build_object('r', true), 'revert: an open prior store restores as today (true)');
select is(pg_temp.st(1), 'on_vacation_leave|open|0', 'revert: status and store restored, movement deleted');
select is(pg_temp.rv(2), jsonb_build_object('sqlstate', 'P0001', 'msg', 'revert_awol_unverified: the old store has closed'),
          'revert: a closed prior store raises P0001 with the constant text');
select is(pg_temp.st(2), 'awol_unverified|other|1', 'revert: the refusal wrote nothing (employee unchanged, movement still there)');
select is(pg_temp.rv(3), jsonb_build_object('r', true), 'revert: the guard already on that closed store is not NEWLY placed there, so it reverts');
select is(pg_temp.st(3), 'on_vacation_leave|closed|0', 'revert: ... and ends on the same store');
select is(pg_temp.rv(4), jsonb_build_object('r', false), 'revert: a movement that is not awol_unverified is still "not applicable" (false)');
select is(pg_temp.rv(5), jsonb_build_object('r', false), 'revert: a legacy movement with no prior_status is still "not applicable" (false)');
select is(pg_temp.st(5), 'awol_unverified|other|1', 'revert: nothing written for the not-applicable cases');
select is(public.revert_awol_unverified('f7f7f7f7-0000-4000-8000-0000000009ff'), false, 'revert: an unknown movement id is still false');
select is(pg_temp.rv(6), jsonb_build_object('r', true), 'revert: a guard on a closed store whose prior store is OPEN reverts onto the open store');
select is(pg_temp.st(6), 'on_vacation_leave|open|0', 'revert: ... and moves off the closed store');
select is(pg_temp.rv(7), jsonb_build_object('r', true), 'revert: no prior_detachment_id keeps the current store (closed or not): not a new placement');
select is(pg_temp.st(7), 'on_vacation_leave|closed|0', 'revert: ... store unchanged');

-- ===== apply_awol_unverified =========================================================================================================
select pg_temp.mkg(11, 'on_vacation_leave', 'open');   select pg_temp.mkm(11, 'on_vacation_leave', 'on_duty', 'open');   -- the normal flip
select pg_temp.mkg(12, 'on_vacation_leave', 'closed'); select pg_temp.mkm(12, 'on_vacation_leave', 'on_duty', 'open');   -- ACTIVE guard on a closed store: still flagged
select pg_temp.mkg(13, 'resigned', 'closed');          select pg_temp.mkm(13, 'on_vacation_leave', 'on_duty', 'open');   -- LEGACY permanent-out row on a closed store: refused
select pg_temp.mkg(14, 'resigned', 'open');            select pg_temp.mkm(14, 'on_vacation_leave', 'on_duty', 'open');   -- permanent-out on an OPEN store: TOCTOU skip as before (NULL)
select pg_temp.mkg(15, 'on_duty', 'closed');           select pg_temp.mkm(15, 'on_vacation_leave', 'on_duty', 'open');   -- no longer on the leave: skip (NULL)
update public.employees set status = 'on_duty' where id = pg_temp.g(15);

select is(pg_temp.ap(11), jsonb_build_object('r', 'id'), 'apply: a guard still on the lapsed leave is flagged as today (returns the new movement id)');
select is(pg_temp.st(11), 'awol_unverified|open|2', 'apply: status flipped, one movement added');
select is(pg_temp.ap(12), jsonb_build_object('r', 'id'), 'apply: an ACTIVE guard sitting on a closed store is still flagged AWOL');
select is(pg_temp.st(12), 'awol_unverified|closed|2', 'apply: ... on the same closed store');
select is(pg_temp.ap(13), jsonb_build_object('sqlstate', 'P0001', 'msg', 'apply_awol_unverified: the store has closed'),
          'apply: a legacy permanent-out row on a closed store raises P0001 with the constant text');
select is(pg_temp.st(13), 'resigned|closed|1', 'apply: the refusal wrote nothing (no movement, no status change)');
select is(pg_temp.ap(14), jsonb_build_object('r', 'null'), 'apply: a permanent-out row on an OPEN store is skipped (NULL) exactly as before');
select is(pg_temp.st(14), 'resigned|open|1', 'apply: nothing written for the skip');
select is(pg_temp.ap(15), jsonb_build_object('r', 'null'), 'apply: a guard no longer on the leave is skipped (NULL) as before');
select is(public.apply_awol_unverified('e7e7e7e7-0000-4000-8000-0000000009ff', pg_temp.m(11)), null, 'apply: an unknown guard is still NULL');

-- ===== the real role =================================================================================================================
select pg_temp.mkg(21, 'awol_unverified', 'other'); select pg_temp.mkm(21, 'awol_unverified', 'on_vacation_leave', 'open');
select pg_temp.mkg(22, 'awol_unverified', 'other'); select pg_temp.mkm(22, 'awol_unverified', 'on_vacation_leave', 'closed');
grant execute on function pg_temp.rv(int) to service_role;
grant execute on function pg_temp.st(int) to service_role;
set local role service_role;
select is(pg_temp.rv(21), jsonb_build_object('r', true), 'service_role: the open-store revert works (the helper call is reachable by the real role)');
select is(pg_temp.rv(22)->>'sqlstate', 'P0001', 'service_role: the closed-store refusal is raised for the real role');
reset role;
set local role authenticated;
select throws_ok($$select public.revert_awol_unverified('f7f7f7f7-0000-4000-8000-000000000015')$$, '42501', null, 'authenticated: denied');
reset role;

select * from finish();
rollback;
