-- Proof for the guard_requests filer write guard (#2166 addendum A; migration 20261208100000_guard_request_audit_insert_scope.sql), executed as the
-- REAL session roles (`set local role` + request.jwt.claims). Run by `supabase test db` (scripts/verify.mjs `db` step).
--
-- THE HOLE (found by the plan review): guard_requests "scoped_update" = admin tier OR the filer, with no column limit and no trigger, and "scoped_insert"
-- only checks filing_supervisor_id = auth.uid(). A filer could therefore, straight through the API, UPDATE their own request to status 'approved'
-- (+ approved_by / admin_assigned_detachment_id / materialized_movement_id ...) or INSERT one already approved, and the nightly cron would
-- materialize it with no admin decision.
-- THE GUARD: BEFORE INSERT OR UPDATE trigger guard_requests_filer_write_guard (SECURITY INVOKER). It acts only when current_user = 'authenticated'
-- (definer functions, service_role and the owner are untouched) AND the caller is not admin tier. INSERT (R1-F1, an allowlist): status 'pending', every column outside
-- the set createRequest writes is NULL (approval / flag / cancel / admin fields / materialization link and any column added later), and filed_at / created_at
-- are forced to now(). UPDATE: only start_date, end_date, reason, status, flagged_*, cancelled_* may change (allowlist), the status
-- may only move flagged -> pending, flag wiped, or pending | flagged | approved -> cancelled (cancelled_by = the caller, cancelled_actor_role
-- 'supervisor', cancelled_at set), and dates / reason only change while the request is pending or flagged.
--
-- D1 (#2218, owner 2026-11-17; migration 20261213100000): a non-admin filer may NOT cancel a request that still carries a materialized movement, whatever
-- the source status (a guard_out undo-approval leaves a linked PENDING row); an administrator's cancel (restore RPC) puts the guard back. Twins: the same cancel
-- on an unlinked request, an admin-tier caller, and service_role.
--
-- FILING SCOPE (#2312; migration 20261221100000): the INSERT branch also refuses a session caller who does not supervise the request's store (an employee
-- row of theirs, through user_id or linked_user_ids, with a detachment_supervisors row for the store) or whose subject guard is not at that store, through a direct
-- INSERT as through guard_request_file (rls_guard_request_file.test.sql). Before it, any active user could file for any guard at any store. Admin tier files anywhere.
--
-- FREEZE (owner 2026-11-19; same migration): for EVERY session that is current_user authenticated, admin tier included, an UPDATE of start_date, end_date,
-- detachment_id or subject_guard_id on a swap_day_off / consecutive_day_off request that is no longer pending / flagged is refused (42501): the seed trigger skips a closed
-- request, so an admin who then undid the approval would find co-guard votes still keyed to the old dates / store / guard. Undo the approval first. Any other type, a pending
-- request, any other column, and service_role / postgres / DEFINER code are untouched (twins below).
-- R1-B1: the same refusal when the UPDATE itself closes the request (status = approved + a new store in ONE statement, then a status-only undo would reopen it with the old
-- electorate). R1-F1: a session INSERT (admin tier included) of an already approved swap at a store its guard is not in is refused; the same INSERT as service_role lands.
--
-- DEPLOYMENT EDIT (#2647 PR B; migration 20270122110300_guard_request_write_rules.sql): the same trigger now also binds an admin-tier session who cannot edit Deployment (a
-- RESTRICTED admin) and a service key that names a user (R4-1: it is that user; service_role bypasses RLS, so scoped_insert / scoped_update are restated). The editor (adm
-- here) keeps today's admin behaviour; a restricted admin files pending requests, cancels, undoes an approval and resubmits their own flagged request, and cannot approve, flag,
-- un-flag another user's request, INSERT an approved one, re-point an approved one or touch the movement link. The system (owner, service_role without a sub and with absent or
-- service_role claims) stays untouched; claims alone never make the system. The last section of this file proves each of these.
--
-- TWIN RULE: every DENY changes one column (or one fact) away from an asserted ALLOW twin on the same kind of request.
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(196);

insert into auth.users (id, email, aud, role) values
  ('c7c7c7c7-0000-4000-8000-0000000000a1', 'pgtap-fg-admin@pgtap.invalid',  'authenticated', 'authenticated'),
  ('c7c7c7c7-0000-4000-8000-0000000000b1', 'pgtap-fg-filer@pgtap.invalid',  'authenticated', 'authenticated'),
  ('c7c7c7c7-0000-4000-8000-0000000000b2', 'pgtap-fg-other@pgtap.invalid',  'authenticated', 'authenticated'),
  ('c7c7c7c7-0000-4000-8000-0000000000b3', 'pgtap-fg-linked@pgtap.invalid', 'authenticated', 'authenticated'),
  ('c7c7c7c7-0000-4000-8000-0000000000b4', 'pgtap-fg-st2@pgtap.invalid',    'authenticated', 'authenticated'),
  ('c7c7c7c7-0000-4000-8000-0000000000b5', 'pgtap-fg-noemp@pgtap.invalid',  'authenticated', 'authenticated'),
  ('c7c7c7c7-0000-4000-8000-0000000000a2', 'pgtap-fg-rst@pgtap.invalid',    'authenticated', 'authenticated'),
  ('c7c7c7c7-0000-4000-8000-0000000000a3', 'pgtap-fg-rsc@pgtap.invalid',    'authenticated', 'authenticated'),
  ('c7c7c7c7-0000-4000-8000-0000000000a4', 'pgtap-fg-ina@pgtap.invalid',    'authenticated', 'authenticated');
-- adm is a Deployment editor (#2647 PR B): every existing admin-tier allow below (approve, flag, un-flag, admin_note, back-dated filed_at, the future column) is the EDITOR's, and its freeze / R1-F1 / D1
-- twins keep their meaning. The new denies are the restricted admins: rst = an admin with no classification, rsc = a classified admin whose class carries a Deployment write restriction, ina = an inactive editor.
update public.profiles set roles = array['admin', 'super_admin'], status = 'active' where id = 'c7c7c7c7-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['admin'], status = 'active' where id = 'c7c7c7c7-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['admin'], admin_classifications = array['hr'], status = 'active' where id = 'c7c7c7c7-0000-4000-8000-0000000000a3';
update public.profiles set roles = array['admin', 'super_admin'], status = 'inactive' where id = 'c7c7c7c7-0000-4000-8000-0000000000a4';
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('hr', 'deployment', 'write');
update public.profiles set roles = array['supervisor'], status = 'active' where id in ('c7c7c7c7-0000-4000-8000-0000000000b1', 'c7c7c7c7-0000-4000-8000-0000000000b2',
  'c7c7c7c7-0000-4000-8000-0000000000b3', 'c7c7c7c7-0000-4000-8000-0000000000b4', 'c7c7c7c7-0000-4000-8000-0000000000b5');
insert into public.clients (id, name) values ('c7c7c7c7-0000-4000-8000-0000000000d1', 'pgTAP FG Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('c7c7c7c7-0000-4000-8000-000000000001', 'pgTAP FG Store',  'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-0000000000d1', '2025-01-01'),
  ('c7c7c7c7-0000-4000-8000-000000000002', 'pgTAP FG Target', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-0000000000d1', '2025-01-01');

create function pg_temp.u(p text) returns uuid language sql immutable as $f$
  select case p when 'adm' then 'c7c7c7c7-0000-4000-8000-0000000000a1' when 'fil' then 'c7c7c7c7-0000-4000-8000-0000000000b1'
                when 'oth' then 'c7c7c7c7-0000-4000-8000-0000000000b2' when 'lnk' then 'c7c7c7c7-0000-4000-8000-0000000000b3'
                when 'st2' then 'c7c7c7c7-0000-4000-8000-0000000000b4' when 'noe' then 'c7c7c7c7-0000-4000-8000-0000000000b5'
                when 'rst' then 'c7c7c7c7-0000-4000-8000-0000000000a2' when 'rsc' then 'c7c7c7c7-0000-4000-8000-0000000000a3'
                when 'ina' then 'c7c7c7c7-0000-4000-8000-0000000000a4' end::uuid $f$;
create function pg_temp.g(n int) returns uuid language sql immutable as $f$ select ('e7e7e7e7-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.q(n int) returns uuid language sql immutable as $f$ select ('f7f7f7f7-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.today() returns date language sql as $f$ select (now() at time zone 'Asia/Manila')::date $f$;
create function pg_temp.as_user(p_sub uuid) returns void language sql as $f$ select set_config('request.jwt.claims', '{"sub":"' || p_sub || '","role":"authenticated"}', true) $f$;
-- a service-key session that names a user (R4-1: it is that user): used under `set local role service_role`
create function pg_temp.as_named(p_sub uuid) returns void language sql as $f$ select set_config('request.jwt.claims', '{"sub":"' || p_sub || '","role":"service_role"}', true) $f$;
-- request n (vacation leave, 10 days back: outside the cron window) in p_status filed by fil, built by the privileged connection
create function pg_temp.mk(n int, p_status text, p_days int default -10) returns void language plpgsql as $f$
begin
  insert into public.employees (id, employee_type, status, detachment_id) values (pg_temp.g(n), 'guard', 'on_duty', 'c7c7c7c7-0000-4000-8000-000000000001');
  insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted,
                                     approved_by, approved_at, flagged_by, flagged_at, cancelled_by, cancelled_at, cancelled_actor_role)
  values (pg_temp.q(n), 'vacation_leave', p_status, pg_temp.g(n), pg_temp.u('fil'), 'c7c7c7c7-0000-4000-8000-000000000001',
          pg_temp.today() + p_days, pg_temp.today() + p_days + 1, pg_temp.today() - 12,
          case when p_status = 'approved'  then pg_temp.u('adm') end, case when p_status = 'approved'  then now() end,
          case when p_status = 'flagged'   then pg_temp.u('adm') end, case when p_status = 'flagged'   then now() end,
          case when p_status = 'cancelled' then pg_temp.u('fil') end, case when p_status = 'cancelled' then now() end,
          case when p_status = 'cancelled' then 'supervisor' end);
end $f$;
create function pg_temp.upd(n int, p_set text) returns text language sql as $f$ select format('update public.guard_requests set %s where id = %L', p_set, pg_temp.q(n)) $f$;
-- 'status|start_date offset|reason|approved_by set?|admin_note|assigned store set?|linked?|flagged_at set?|cancelled_by'
create function pg_temp.st(n int) returns text language sql as $f$
  select r.status || '|' || (r.start_date - pg_temp.today())::text || '|' || coalesce(r.reason, '-') || '|' || (r.approved_by is not null)::text || '|' || coalesce(r.admin_note, '-')
         || '|' || (r.admin_assigned_detachment_id is not null)::text || '|' || (r.materialized_movement_id is not null)::text
         || '|' || (r.flagged_at is not null)::text || '|' || coalesce(case r.cancelled_by when pg_temp.u('fil') then 'fil' when pg_temp.u('oth') then 'oth' end, '-')
    from public.guard_requests r where r.id = pg_temp.q(n) $f$;
-- the same INSERT at store p_store (1 | 2) for guard number p_guard
create function pg_temp.new_req_at(n int, p_filer text, p_store int, p_guard int) returns text language sql as $f$
  select format('insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted) values (%L, %L, %L, %L, %L, %L, %L, %L, %L)',
                pg_temp.q(n), 'vacation_leave', 'pending', pg_temp.g(p_guard), pg_temp.u(p_filer), format('c7c7c7c7-0000-4000-8000-%s', lpad(p_store::text, 12, '0')),
                pg_temp.today() + 20, pg_temp.today() + 21, pg_temp.today()) $f$;
-- an INSERT of a request filed by p_filer with extra columns / values
create function pg_temp.new_req(n int, p_filer text, p_status text, p_cols text default '', p_vals text default '') returns text language sql as $f$
  select format('insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted%s) values (%L, %L, %L, %L, %L, %L, %L, %L, %L%s)',
                p_cols, pg_temp.q(n), 'vacation_leave', p_status, pg_temp.g(n), pg_temp.u(p_filer), 'c7c7c7c7-0000-4000-8000-000000000001',
                pg_temp.today() + 20, pg_temp.today() + 21, pg_temp.today(), p_vals) $f$;

-- supervisor scope (#2312). fil: employee row (user_id) + a store-1 assignment. lnk: reaches its employee row only through linked_user_ids, store-1 assignment.
-- oth: an employee row at store 1 but NO assignment. st2: assigned to store 2 only. noe: a supervisor profile with no employee row at all.
insert into public.employees (id, employee_type, status, detachment_id, user_id, linked_user_ids) values
  (pg_temp.g(100), 'guard', 'on_duty', 'c7c7c7c7-0000-4000-8000-000000000001', pg_temp.u('fil'), '{}'),
  (pg_temp.g(101), 'guard', 'on_duty', 'c7c7c7c7-0000-4000-8000-000000000001', pg_temp.u('oth'), '{}'),
  (pg_temp.g(102), 'guard', 'on_duty', 'c7c7c7c7-0000-4000-8000-000000000001', null, array[pg_temp.u('lnk')]),
  (pg_temp.g(103), 'guard', 'on_duty', 'c7c7c7c7-0000-4000-8000-000000000002', pg_temp.u('st2'), '{}');
insert into public.detachment_supervisors (detachment_id, employee_id) values
  ('c7c7c7c7-0000-4000-8000-000000000001', pg_temp.g(100)), ('c7c7c7c7-0000-4000-8000-000000000001', pg_temp.g(102)), ('c7c7c7c7-0000-4000-8000-000000000002', pg_temp.g(103));

select pg_temp.mk(1, 'pending'); select pg_temp.mk(2, 'flagged'); select pg_temp.mk(3, 'pending'); select pg_temp.mk(4, 'flagged'); select pg_temp.mk(5, 'approved');
select pg_temp.mk(6, 'cancelled'); select pg_temp.mk(7, 'approved'); select pg_temp.mk(8, 'pending'); select pg_temp.mk(9, 'pending'); select pg_temp.mk(10, 'pending');
select pg_temp.mk(11, 'pending'); select pg_temp.mk(12, 'pending'); select pg_temp.mk(13, 'approved'); select pg_temp.mk(14, 'flagged');
insert into public.employees (id, employee_type, status, detachment_id)
  select pg_temp.g(n), 'guard', 'on_duty', 'c7c7c7c7-0000-4000-8000-000000000001' from unnest(array[21, 22, 23, 24, 25, 26, 27, 28, 31, 41, 42, 43, 44, 45, 61, 63, 64, 65, 67]) n;
insert into public.employees (id, employee_type, status, detachment_id)
  select pg_temp.g(n), 'guard', 'on_duty', 'c7c7c7c7-0000-4000-8000-000000000002' from unnest(array[104, 105]) n;
-- a column added by a future migration: outside createRequest's insert set, so the INSERT allowlist must refuse a value in it (rolls back with the test)
alter table public.guard_requests add column zz_future_col text;
-- a real movement id for the materialized_movement_id probe: request 13 materializes through the DEFINER function (as the owner)
select public.materialize_one_request(pg_temp.q(13));
create temp table mv as select materialized_movement_id as id from public.guard_requests where id = pg_temp.q(13);
grant all on mv to authenticated;
select isnt((select id from mv), null, 'fixture: request 13 materialized and linked a movement (definer path, privileged connection)');

-- ===== shape =======================================================================================================================
select has_trigger('public', 'guard_requests', 'guard_requests_filer_write_guard', 'guard_requests carries guard_requests_filer_write_guard');
select is((select (t.tgtype & 2) <> 0 and (t.tgtype & 4) <> 0 and (t.tgtype & 16) <> 0 and (t.tgtype & 1) <> 0 from pg_trigger t where t.tgname = 'guard_requests_filer_write_guard'),
          true, 'it is BEFORE INSERT OR UPDATE, FOR EACH ROW');
select is((select p.prosecdef from pg_proc p where p.oid = to_regprocedure('public.guard_requests_filer_write_guard()')), false, 'the function is SECURITY INVOKER');
select ok((select 'search_path=""' = any (p.proconfig) from pg_proc p where p.oid = to_regprocedure('public.guard_requests_filer_write_guard()')), 'its search_path is pinned empty (h33)');
select ok(not has_function_privilege('anon', 'public.guard_requests_filer_write_guard()', 'execute')
          and not has_function_privilege('authenticated', 'public.guard_requests_filer_write_guard()', 'execute'), 'anon and authenticated hold no EXECUTE on it (a trigger needs none)');
select is((select count(*)::int from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
            where p.oid = to_regprocedure('public.guard_requests_filer_write_guard()') and a.grantee = 0), 0, 'PUBLIC holds no EXECUTE on it');

-- ===== the filer: A0 (the hole) and the denied twins ================================================================================
set local role authenticated;
select pg_temp.as_user(pg_temp.u('fil'));
-- ALLOW twin for the denies on a pending request: a date / reason edit
select lives_ok(pg_temp.upd(1, $s$ start_date = pg_temp.today() + 1, end_date = pg_temp.today() + 2, reason = 'edited by the filer' $s$), 'ALLOW filer edits dates + reason of their pending request');
select is(pg_temp.st(1), 'pending|' || '1' || '|edited by the filer|false|-|false|false|false|-', 'ALLOW: the edit landed');
-- A0 (a): the self-approval itself
select throws_ok(pg_temp.upd(1, $s$ status = 'approved', approved_by = (select pg_temp.u('fil')), approved_at = now() $s$), '42501', null, 'A0(a) DENY filer approves their own request (status approved + approved_by + approved_at)');
select throws_ok(pg_temp.upd(1, $s$ status = 'approved' $s$), '42501', null, 'DENY status pending -> approved alone (twin: the date edit)');
select throws_ok(pg_temp.upd(1, $s$ approved_by = (select pg_temp.u('fil')) $s$), '42501', null, 'DENY approved_by alone (twin: the date edit)');
select throws_ok(pg_temp.upd(1, $s$ approved_at = now() $s$), '42501', null, 'DENY approved_at alone');
select throws_ok(pg_temp.upd(1, $s$ admin_note = 'ok by me' $s$), '42501', null, 'DENY admin_note alone');
select throws_ok(pg_temp.upd(1, $s$ admin_assigned_detachment_id = 'c7c7c7c7-0000-4000-8000-000000000002' $s$), '42501', null, 'DENY admin_assigned_detachment_id alone');
select throws_ok(pg_temp.upd(1, $s$ materialized_movement_id = (select id from mv) $s$), '42501', null, 'DENY materialized_movement_id alone');
select throws_ok(pg_temp.upd(1, format($s$ subject_guard_id = %L $s$, pg_temp.g(2))), '42501', null, 'DENY subject_guard_id alone');
select throws_ok(pg_temp.upd(1, format($s$ filing_supervisor_id = %L $s$, pg_temp.u('oth'))), '42501', null, 'DENY filing_supervisor_id alone (hand-off to another user)');
select throws_ok(pg_temp.upd(1, $s$ status = 'flagged' $s$), '42501', null, 'DENY the filer flagging (status pending -> flagged)');
select throws_ok(pg_temp.upd(1, $s$ flagged_at = now() $s$), '42501', null, 'DENY flagged_at set while the request is not being un-flagged');
select throws_ok(pg_temp.upd(1, format($s$ cancelled_by = %L $s$, pg_temp.u('fil'))), '42501', null, 'DENY cancelled_by set without a cancel');
select throws_ok(pg_temp.upd(1, $s$ detachment_id = 'c7c7c7c7-0000-4000-8000-000000000002' $s$), '42501', null, 'DENY detachment_id alone (any column outside the allowlist)');
select throws_ok(pg_temp.upd(1, $s$ supervisor_recommendation = 'yes' $s$), '42501', null, 'DENY supervisor_recommendation alone (any column outside the allowlist)');
select is(pg_temp.st(1), 'pending|' || '1' || '|edited by the filer|false|-|false|false|false|-', 'every deny left the request exactly as the allowed edit left it');

-- flagged: edit while flagged, un-flag with the flag wiped (ALLOW); keep the flag / approve (DENY)
select lives_ok(pg_temp.upd(2, $s$ start_date = pg_temp.today() + 3, end_date = pg_temp.today() + 4, reason = 'fixed after flag' $s$), 'ALLOW filer edits dates + reason of their flagged request');
select throws_ok(pg_temp.upd(2, $s$ status = 'approved', flagged_at = null, flagged_by = null $s$), '42501', null, 'DENY flagged -> approved');
select throws_ok(pg_temp.upd(2, $s$ status = 'pending' $s$), '42501', null, 'DENY flagged -> pending that leaves the flag in place (twin: the wipe)');
select throws_ok(pg_temp.upd(2, $s$ status = 'pending', flagged_at = null $s$), '42501', null, 'DENY flagged -> pending that wipes only flagged_at (flagged_by stays)');
select lives_ok(pg_temp.upd(2, $s$ status = 'pending', flagged_at = null, flagged_by = null $s$), 'ALLOW flagged -> pending with the flag wiped (resubmit)');
select is(pg_temp.st(2), 'pending|3|fixed after flag|false|-|false|false|false|-', 'ALLOW: the resubmit landed (pending, flag cleared)');

-- cancel: pending, flagged, approved (ALLOW); wrong actor / role / no timestamp (DENY)
select lives_ok(pg_temp.upd(3, format($s$ status = 'cancelled', cancelled_at = now(), cancelled_by = %L, cancelled_actor_role = 'supervisor' $s$, pg_temp.u('fil'))), 'ALLOW filer cancels a pending request');
select lives_ok(pg_temp.upd(4, format($s$ status = 'cancelled', cancelled_at = now(), cancelled_by = %L, cancelled_actor_role = 'supervisor' $s$, pg_temp.u('fil'))), 'ALLOW filer cancels a flagged request');
select lives_ok(pg_temp.upd(5, format($s$ status = 'cancelled', cancelled_at = now(), cancelled_by = %L, cancelled_actor_role = 'supervisor' $s$, pg_temp.u('fil'))), 'ALLOW filer cancels an approved request (approved_* stay as they were)');
select is(pg_temp.st(5), 'cancelled|-10|-|true|-|false|false|false|fil', 'ALLOW: the approved request is cancelled with the approval fields untouched');
select throws_ok(pg_temp.upd(8, format($s$ status = 'cancelled', cancelled_at = now(), cancelled_by = %L, cancelled_actor_role = 'supervisor' $s$, pg_temp.u('oth'))), '42501', null, 'DENY cancel with cancelled_by = another user (twin: cancelled_by = self)');
select throws_ok(pg_temp.upd(9, format($s$ status = 'cancelled', cancelled_at = now(), cancelled_by = %L, cancelled_actor_role = 'admin' $s$, pg_temp.u('fil'))), '42501', null, 'DENY cancel claiming cancelled_actor_role admin (twin: supervisor)');
select throws_ok(pg_temp.upd(10, format($s$ status = 'cancelled', cancelled_by = %L, cancelled_actor_role = 'supervisor' $s$, pg_temp.u('fil'))), '42501', null, 'DENY cancel without cancelled_at (twin: with it)');
select lives_ok(pg_temp.upd(8, format($s$ status = 'cancelled', cancelled_at = now(), cancelled_by = %L, cancelled_actor_role = 'supervisor' $s$, pg_temp.u('fil'))), 'ALLOW twin: the same cancel with cancelled_by = self');
-- terminal / approved states
select throws_ok(pg_temp.upd(6, $s$ status = 'pending' $s$), '42501', null, 'DENY un-cancel (cancelled -> pending)');
select throws_ok(pg_temp.upd(6, $s$ status = 'pending', cancelled_at = null, cancelled_by = null, cancelled_actor_role = null $s$), '42501', null, 'DENY un-cancel that also wipes the cancel fields');
select throws_ok(pg_temp.upd(6, $s$ reason = 'edited after cancel' $s$), '42501', null, 'DENY a reason edit on a cancelled request (twin: the pending edit)');
select throws_ok(pg_temp.upd(7, $s$ start_date = pg_temp.today() + 9, end_date = pg_temp.today() + 10 $s$), '42501', null, 'DENY a date edit on an APPROVED request (twin: the pending edit)');
select throws_ok(pg_temp.upd(7, $s$ status = 'pending', approved_at = null, approved_by = null $s$), '42501', null, 'DENY the filer un-approving (approved -> pending is admin only)');

-- INSERT
select lives_ok(pg_temp.new_req(21, 'fil', 'pending'), 'ALLOW filer files a pending request');
select throws_ok(pg_temp.new_req(22, 'fil', 'approved'), '42501', null, 'A0(b) DENY INSERT with status approved (twin: pending)');
select throws_ok(pg_temp.new_req(23, 'fil', 'pending', ', admin_note', ', ''x'''), '42501', null, 'DENY INSERT with admin_note set (twin: without)');
select throws_ok(pg_temp.new_req(24, 'fil', 'pending', ', admin_assigned_detachment_id', ', ''c7c7c7c7-0000-4000-8000-000000000002'''), '42501', null, 'DENY INSERT with admin_assigned_detachment_id');
select throws_ok(pg_temp.new_req(25, 'fil', 'pending', ', approved_by', format(', %L', pg_temp.u('fil'))), '42501', null, 'DENY INSERT with approved_by');
select throws_ok(pg_temp.new_req(26, 'fil', 'pending', ', materialized_movement_id', format(', %L', (select id from mv))), '42501', null, 'DENY INSERT with materialized_movement_id');
select throws_ok(pg_temp.new_req(27, 'fil', 'flagged'), '42501', null, 'DENY INSERT already flagged');
select throws_ok(pg_temp.new_req(28, 'fil', 'cancelled'), '42501', null, 'DENY INSERT already cancelled');
-- R1-F1: forged timestamps are overwritten (filed_at feeds decision-support), a column outside the allowlist is refused
select lives_ok(pg_temp.new_req(41, 'fil', 'pending', ', filed_at, created_at', ', now() - interval ''30 days'', now() - interval ''31 days'''), 'ALLOW filer INSERT carrying a forged filed_at / created_at (the values are overwritten, twin of the admin-tier row)');
select is((select filed_at = now() and created_at = now() from public.guard_requests where id = pg_temp.q(41)), true, 'the forged filed_at / created_at were forced to now()');
select throws_ok(pg_temp.new_req(42, 'fil', 'pending', ', zz_future_col', ', ''x'''), '42501', null, 'DENY INSERT with a value in a column outside createRequest''s set (twin: the same insert without it)');
select lives_ok(pg_temp.new_req(42, 'fil', 'pending'), 'ALLOW twin: the same INSERT leaving the future column NULL');
select is((select count(*)::int from public.guard_requests where id = pg_temp.q(42) and zz_future_col is null), 1, 'ALLOW: that insert landed with the future column NULL');
select lives_ok(pg_temp.new_req(45, 'fil', 'pending', ', location_during_leave, supervisor_remarks', ', ''Pgtap City'', ''ok'''), 'ALLOW INSERT with columns inside createRequest''s set (location_during_leave, supervisor_remarks)');

-- FILING SCOPE (#2312). ALLOW twins first: the supervisor whose employee row is reached through linked_user_ids, and the supervisor of store 2 filing at store 2 for a store-2 guard
select pg_temp.as_user(pg_temp.u('lnk'));
select lives_ok(pg_temp.new_req(61, 'lnk', 'pending'), 'SCOPE ALLOW supervisor (employee row reached through linked_user_ids) files for a guard at the store they supervise');
select pg_temp.as_user(pg_temp.u('st2'));
select lives_ok(pg_temp.new_req_at(62, 'st2', 2, 104), 'SCOPE ALLOW supervisor of store 2 files for a store-2 guard at store 2 (twin of the store-1 deny below)');
-- DENY: each differs from an ALLOW twin by one fact
select pg_temp.as_user(pg_temp.u('oth'));
select throws_ok(pg_temp.new_req(63, 'oth', 'pending'), '42501', null, 'SCOPE DENY supervisor with an employee row but NO detachment_supervisors row (twin: the assigned supervisor)');
select pg_temp.as_user(pg_temp.u('noe'));
select throws_ok(pg_temp.new_req(64, 'noe', 'pending'), '42501', null, 'SCOPE DENY supervisor with no employee row at all');
select pg_temp.as_user(pg_temp.u('st2'));
select throws_ok(pg_temp.new_req(65, 'st2', 'pending'), '42501', null, 'SCOPE DENY supervisor of store 2 files at store 1 (a store they do not supervise; twin: store 2)');
select pg_temp.as_user(pg_temp.u('fil'));
select throws_ok(pg_temp.new_req_at(66, 'fil', 1, 105), '42501', null, 'SCOPE DENY supervisor of store 1 names a guard who belongs to store 2 (twin: a store-1 guard)');
select is((select count(*)::int from public.guard_requests where id in (pg_temp.q(63), pg_temp.q(64), pg_temp.q(65), pg_temp.q(66))), 0, 'SCOPE DENY: none of the four refused filings wrote a row');
-- admin tier files anywhere: a store-2 request for a store-1 guard, by an admin with no assignment at all
select pg_temp.as_user(pg_temp.u('adm'));
select lives_ok(pg_temp.new_req_at(67, 'adm', 2, 67), 'SCOPE ALLOW admin-tier files at any store for any guard (no detachment_supervisors row needed)');

-- ===== admin tier: the trigger is a no-op ==========================================================================================
select pg_temp.as_user(pg_temp.u('adm'));
select lives_ok(pg_temp.upd(11, format($s$ admin_note = 'checked', admin_assigned_detachment_id = 'c7c7c7c7-0000-4000-8000-000000000002' $s$)), 'ALLOW admin sets admin_note + admin_assigned_detachment_id (twin of the filer denies)');
select lives_ok(pg_temp.upd(11, format($s$ status = 'approved', approved_by = %L, approved_at = now() $s$, pg_temp.u('adm'))), 'ALLOW admin approves (twin of A0(a))');
select lives_ok(pg_temp.upd(11, $s$ start_date = pg_temp.today() + 9, end_date = pg_temp.today() + 10 $s$), 'ALLOW admin edits the dates of an approved request (twin of the filer deny)');
select lives_ok(pg_temp.upd(12, format($s$ status = 'flagged', flagged_by = %L, flagged_at = now(), admin_note = 'please fix' $s$, pg_temp.u('adm'))), 'ALLOW admin flags with a note');
select lives_ok(pg_temp.upd(14, $s$ status = 'pending', flagged_at = null, flagged_by = null $s$), 'ALLOW admin un-flags');
select is(pg_temp.st(11), 'approved|9|-|true|checked|true|false|false|-', 'ALLOW: the admin''s approval landed');
select lives_ok(pg_temp.new_req(31, 'adm', 'approved'), 'ALLOW the Deployment EDITOR INSERTs an approved request (twin of A0(b); I3; the restricted deny twin is I2 below)');
select lives_ok(pg_temp.new_req(43, 'adm', 'pending', ', filed_at, created_at', ', now() - interval ''30 days'', now() - interval ''31 days'''), 'ALLOW admin-tier INSERT with an explicit filed_at / created_at (twin of the filer forgeries)');
select is((select filed_at = now() - interval '30 days' and created_at = now() - interval '31 days' from public.guard_requests where id = pg_temp.q(43)), true, 'ALLOW: the admin-tier insert kept its filed_at / created_at (the trigger is a no-op for them)');
select lives_ok(pg_temp.new_req(44, 'adm', 'pending', ', zz_future_col', ', ''x'''), 'ALLOW the Deployment EDITOR INSERTs with a value in a future column (I3; twin of the filer deny)');

-- ===== service_role and the definer function are untouched =========================================================================
set local role service_role;
select set_config('request.jwt.claims', '', true);
select lives_ok(pg_temp.upd(1, $s$ admin_note = 'service role note', approved_by = null $s$), 'ALLOW service_role writes any column (current_user is not authenticated)');
reset role;
select is((select admin_note from public.guard_requests where id = pg_temp.q(1)), 'service role note', 'ALLOW: the service_role write landed');
-- a SECURITY DEFINER function runs as its owner whatever the JWT says (materialize_one_request itself refuses a non-admin caller, so this is the
-- same situation stated directly): the owner connection with the FILER's claims writes every column, because the guard keys on current_user.
select pg_temp.as_user(pg_temp.u('fil'));
select lives_ok(pg_temp.upd(1, $s$ status = 'approved', approved_by = (select pg_temp.u('adm')), materialized_movement_id = (select id from mv) $s$), 'ALLOW owner / definer writes ignore the JWT (current_user is not authenticated): the guard keys on current_user');
select is(pg_temp.st(1), 'approved|1|edited by the filer|true|service role note|false|true|false|-', 'ALLOW: ... and the write landed (approved, linked)');
select set_config('request.jwt.claims', '', true);

-- ===== D1: a filer cannot cancel a request whose guard was already moved ===========================================================
reset role;
select set_config('request.jwt.claims', '', true);
select pg_temp.mk(51, 'pending'); select pg_temp.mk(52, 'flagged'); select pg_temp.mk(53, 'pending');
update public.guard_requests set materialized_movement_id = (select id from mv) where id in (pg_temp.q(51), pg_temp.q(52));
set local role authenticated;
select pg_temp.as_user(pg_temp.u('fil'));
select throws_ok(pg_temp.upd(13, format($s$ status = 'cancelled', cancelled_at = now(), cancelled_by = %L, cancelled_actor_role = 'supervisor' $s$, pg_temp.u('fil'))), '42501', null, 'D1 DENY filer cancels an APPROVED request with a materialized movement (twin: request 5, approved without a link, cancelled above)');
select throws_ok(pg_temp.upd(51, format($s$ status = 'cancelled', cancelled_at = now(), cancelled_by = %L, cancelled_actor_role = 'supervisor' $s$, pg_temp.u('fil'))), '42501', null, 'D1 / R2-3 DENY filer cancels a linked PENDING request (twin: request 53, pending without a link)');
select throws_ok(pg_temp.upd(52, format($s$ status = 'cancelled', cancelled_at = now(), cancelled_by = %L, cancelled_actor_role = 'supervisor' $s$, pg_temp.u('fil'))), '42501', null, 'D1 / R2-3 DENY filer cancels a linked FLAGGED request (twin: request 4, flagged without a link, cancelled above)');
select lives_ok(pg_temp.upd(53, format($s$ status = 'cancelled', cancelled_at = now(), cancelled_by = %L, cancelled_actor_role = 'supervisor' $s$, pg_temp.u('fil'))), 'D1 ALLOW twin: the same cancel on a pending request without a link');
select is(pg_temp.st(51), 'pending|-10|-|false|-|false|true|false|-', 'D1: the refused cancel changed nothing (still pending, still linked)');
select pg_temp.as_user(pg_temp.u('adm'));
select lives_ok(pg_temp.upd(51, format($s$ status = 'cancelled', cancelled_at = now(), cancelled_by = %L, cancelled_actor_role = 'admin' $s$, pg_temp.u('adm'))), 'D1 ALLOW admin tier cancels the linked pending request (the guard is a no-op for admins)');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '', true);
select lives_ok(pg_temp.upd(52, $s$ status = 'cancelled', cancelled_at = now() $s$), 'D1 ALLOW service_role / definer cancels the linked flagged request');
reset role;

-- ===== FREEZE: an approved swap / consecutive day-off keeps its dates, store and guard, for admin tier too ==================================
reset role;
select set_config('request.jwt.claims', '', true);
create function pg_temp.mkt(n int, p_type text, p_status text) returns void language plpgsql as $f$
begin
  insert into public.employees (id, employee_type, status, detachment_id) values (pg_temp.g(n), 'guard', 'on_duty', 'c7c7c7c7-0000-4000-8000-000000000001');
  insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted, approved_by, approved_at)
  values (pg_temp.q(n), p_type, p_status, pg_temp.g(n), pg_temp.u('fil'), 'c7c7c7c7-0000-4000-8000-000000000001', pg_temp.today() + 20,
          case when p_type = 'consecutive_day_off' then pg_temp.today() + 21 else pg_temp.today() + 20 end, pg_temp.today(),
          case when p_status = 'approved' then pg_temp.u('adm') end, case when p_status = 'approved' then now() end);
end $f$;
select pg_temp.mkt(81, 'swap_day_off', 'approved'); select pg_temp.mkt(82, 'consecutive_day_off', 'approved');
select pg_temp.mkt(83, 'vacation_leave', 'approved');  select pg_temp.mkt(84, 'swap_day_off', 'pending');
set local role authenticated;
select pg_temp.as_user(pg_temp.u('adm'));
select throws_ok(pg_temp.upd(81, $s$ start_date = pg_temp.today() + 25, end_date = pg_temp.today() + 25 $s$), '42501', null, 'FREEZE DENY admin tier changes the dates of an APPROVED swap (twin: a pending swap, a vacation)');
select throws_ok(pg_temp.upd(82, $s$ detachment_id = 'c7c7c7c7-0000-4000-8000-000000000002' $s$), '42501', null, 'FREEZE DENY admin tier re-points the store of an APPROVED consecutive day-off (twin: service_role below)');
select is((select start_date - pg_temp.today() from public.guard_requests where id = pg_temp.q(81)), 20, 'FREEZE DENY: the refused date change left the approved swap as it was');
select lives_ok(pg_temp.upd(81, $s$ admin_note = 'any other column is still the admin''s' $s$), 'FREEZE ALLOW twin: admin tier changes another column of the approved swap');
select lives_ok(pg_temp.upd(83, $s$ start_date = pg_temp.today() + 25, end_date = pg_temp.today() + 26 $s$), 'FREEZE ALLOW admin tier changes the dates of an approved vacation (not a co-guard type: unchanged behaviour)');
select lives_ok(pg_temp.upd(84, $s$ start_date = pg_temp.today() + 25, end_date = pg_temp.today() + 25 $s$), 'FREEZE ALLOW admin tier changes the dates of a PENDING swap (the votes re-seed)');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '', true);
select lives_ok(pg_temp.upd(81, $s$ detachment_id = 'c7c7c7c7-0000-4000-8000-000000000002' $s$), 'FREEZE ALLOW service_role / definer re-points the store of an approved swap (hand repairs and store merges, #2321)');
reset role;
select is((select detachment_id from public.guard_requests where id = pg_temp.q(81)), 'c7c7c7c7-0000-4000-8000-000000000002'::uuid, 'FREEZE ALLOW: the service_role re-point landed');

-- ===== R1-B1 / R1-F1: closing in the same statement, and inserting an already closed swap ===========================================
reset role;
select set_config('request.jwt.claims', '', true);
insert into public.employees (id, employee_type, status, detachment_id)
  select pg_temp.g(n), 'guard', 'on_duty', 'c7c7c7c7-0000-4000-8000-000000000001' from unnest(array[91, 92, 93]) n;
select pg_temp.mkt(85, 'swap_day_off', 'pending'); select pg_temp.mkt(86, 'swap_day_off', 'pending');
-- the same INSERT of a swap for a store-1 guard (n) filed AT p_store, in p_status
create function pg_temp.new_swap(n int, p_status text, p_store int) returns text language sql as $f$
  select format('insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted) values (%L, %L, %L, %L, %L, %L, %L, %L, %L)',
                pg_temp.q(n), 'swap_day_off', p_status, pg_temp.g(n), pg_temp.u('adm'), format('c7c7c7c7-0000-4000-8000-%s', lpad(p_store::text, 12, '0')),
                pg_temp.today() + 20, pg_temp.today() + 20, pg_temp.today()) $f$;
set local role authenticated;
select pg_temp.as_user(pg_temp.u('adm'));
select throws_ok(pg_temp.upd(85, $s$ status = 'approved', detachment_id = 'c7c7c7c7-0000-4000-8000-000000000002' $s$), '42501', null, 'R1-B1 DENY admin tier approves AND re-points the store of a pending swap in one UPDATE (twin: the status-only approve below)');
select is((select status || '|' || detachment_id::text from public.guard_requests where id = pg_temp.q(85)), 'pending|c7c7c7c7-0000-4000-8000-000000000001', 'R1-B1 DENY: the refused combined update left the swap pending at its own store');
select lives_ok(pg_temp.upd(86, $s$ status = 'approved' $s$), 'R1-B1 ALLOW twin: admin tier approves a pending swap with no frozen column changed');
select throws_ok(pg_temp.new_swap(91, 'approved', 2), '42501', null, 'R1-F1 DENY admin tier INSERTs an already approved swap at a store its guard is not in (twin: service_role below)');
select lives_ok(pg_temp.new_swap(92, 'pending', 1), 'R1-F1 ALLOW twin: admin tier INSERTs a pending swap at the guard''s own store');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '', true);
select lives_ok(pg_temp.new_swap(93, 'approved', 2), 'R1-F1 ALLOW service_role / definer INSERTs an already approved swap (history, #2321)');
reset role;

-- ===== PR B (#2647): approval, flag and table-write rules for restricted admins and named service sessions ================================
-- Restricted = an admin-tier session (authenticated, or a service key that names a user: R4-1) who cannot edit Deployment (rst: no classification, rsc: a
-- classified admin with a Deployment write restriction). Editor = adm (the existing allow cases above are the editor's). The failure each block catches: a
-- caller barred from Deployment write approving / flagging, INSERTing an approved request, re-pointing an approved request, or forging / erasing the movement
-- link, through a plain table write; and a service key naming a supervisor bypassing scoped_insert / scoped_update / admin_delete.
reset role;
select set_config('request.jwt.claims', '', true);
grant all on mv to service_role;
insert into public.employees (id, employee_type, status, detachment_id)
  select pg_temp.g(n), 'guard', 'on_duty', 'c7c7c7c7-0000-4000-8000-000000000001' from generate_series(210, 224) n;
-- one request per case, built by the privileged connection (the system)
select pg_temp.mk(v.n, v.s) from (values (230, 'pending'), (231, 'pending'), (232, 'flagged'), (233, 'flagged'), (234, 'flagged'), (235, 'cancelled'), (236, 'pending'),
  (237, 'approved'), (238, 'approved'), (239, 'approved'), (240, 'approved'), (241, 'approved'), (242, 'approved'), (243, 'approved'), (244, 'pending'), (245, 'pending'),
  (246, 'pending'), (247, 'pending'), (248, 'pending'), (249, 'pending'), (250, 'pending'), (251, 'pending'), (252, 'approved'), (253, 'pending'), (254, 'pending'),
  (255, 'cancelled'), (256, 'approved'), (257, 'pending'), (258, 'cancelled'), (259, 'approved'), (270, 'pending'), (271, 'pending')) v(n, s);
select public.materialize_one_request(pg_temp.q(243));   -- 243 carries its own movement link (U8: replace / clear)
update public.guard_requests set filing_supervisor_id = pg_temp.u('rst') where id in (pg_temp.q(234), pg_temp.q(245));   -- rst is the original filer of 234 and 245
select pg_temp.mkt(n, 'swap_day_off', 'pending') from generate_series(260, 265) n;   -- X1: open swap requests carry audit-able votes (seed trigger)
update public.guard_requests set filing_supervisor_id = pg_temp.u('oth') where id = pg_temp.q(260);
insert into public.guard_request_audit (request_id, from_status, to_status, actor_id, actor_role)
  values (pg_temp.q(260), null, 'pending', pg_temp.u('oth'), 'supervisor'), (pg_temp.q(261), null, 'pending', pg_temp.u('fil'), 'supervisor');
create function pg_temp.keep(n int) returns text language sql as $f$   -- request rows | audit rows | vote rows
  select (select count(*) from public.guard_requests where id = pg_temp.q(n))::text || '|' || (select count(*) from public.guard_request_audit where request_id = pg_temp.q(n))::text
         || '|' || ((select count(*) from public.guard_request_coguard_votes where request_id = pg_temp.q(n)) > 0)::text $f$;
select is(pg_temp.keep(260), '1|1|true', 'fixture: request 260 carries a request row, an audit row and vote rows');

-- ---- I1 / I2: INSERT by a restricted admin ----
set local role authenticated;
select pg_temp.as_user(pg_temp.u('rst'));
select lives_ok(pg_temp.new_req(210, 'rst', 'pending'), 'I1 ALLOW restricted admin (no classification) files a pending request of their own');
select pg_temp.as_user(pg_temp.u('rsc'));
select lives_ok(pg_temp.new_req(211, 'rsc', 'pending'), 'I1 ALLOW restricted admin (Deployment write restriction) files a pending request of their own');
select pg_temp.as_user(pg_temp.u('rst'));
select throws_ok(pg_temp.new_req(212, 'rst', 'approved'), '42501', 'guard request: this change needs Deployment edit access', 'I2 DENY restricted admin INSERTs an already approved request (twin: the editor allow at request 31 above)');
select throws_ok(pg_temp.new_req(213, 'rst', 'flagged'), '42501', 'guard request: this change needs Deployment edit access', 'I2 DENY restricted admin INSERTs an already flagged request');
select throws_ok(pg_temp.new_req(214, 'rst', 'pending', ', approved_by', format(', %L', pg_temp.u('rst'))), '42501', 'guard request: this change needs Deployment edit access', 'I2 DENY pending INSERT carrying approved_by');
select throws_ok(pg_temp.new_req(215, 'rst', 'pending', ', admin_assigned_detachment_id', ', ''c7c7c7c7-0000-4000-8000-000000000002'''), '42501', 'guard request: this change needs Deployment edit access', 'I2 DENY pending INSERT carrying admin_assigned_detachment_id');
select throws_ok(pg_temp.new_req(216, 'rst', 'pending', ', materialized_movement_id', format(', %L', (select id from mv))), '42501', 'guard request: this change needs Deployment edit access', 'I2 DENY pending INSERT pre-linked to a movement');
select throws_ok(pg_temp.new_req(217, 'rst', 'pending', ', zz_future_col', ', ''x'''), '42501', 'guard request: this change needs Deployment edit access', 'I2 DENY pending INSERT with a value in a future column (twin: the editor allow at request 44)');
select pg_temp.as_user(pg_temp.u('rsc'));
select throws_ok(pg_temp.new_req(218, 'rsc', 'approved'), '42501', 'guard request: this change needs Deployment edit access', 'I2 DENY the Deployment-write-restricted admin INSERTs an approved request too');
select is((select count(*)::int from public.guard_requests where id in (pg_temp.q(212), pg_temp.q(213), pg_temp.q(214), pg_temp.q(215), pg_temp.q(216), pg_temp.q(217), pg_temp.q(218))), 0, 'I2: none of the seven refused INSERTs wrote a row');

-- ---- I4 / I5: INSERT by a service key ----
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select lives_ok(pg_temp.new_req(220, 'adm', 'approved'), 'I4 ALLOW service_role without a sub (the system: history, seeds) INSERTs an approved request');
select pg_temp.as_named(pg_temp.u('rst'));
select throws_ok(pg_temp.new_req(221, 'rst', 'approved'), '42501', 'guard request: this change needs Deployment edit access', 'I5 DENY a service key naming the restricted admin is that admin: approved INSERT refused');
select pg_temp.as_named(pg_temp.u('adm'));
select lives_ok(pg_temp.new_req(222, 'adm', 'approved'), 'I5 ALLOW twin: a service key naming the editor INSERTs an approved request');
select pg_temp.as_named(pg_temp.u('ina'));
select throws_ok(pg_temp.new_req(223, 'ina', 'pending'), '42501', 'guard request: this change is reserved for an administrator', 'I5 DENY a service key naming an INACTIVE user (scoped_insert needs is_active_user)');
-- fil really supervises store 1 and the subject guard belongs to it: ONLY the restated scoped_insert (filing_supervisor_id = the named user) can refuse
select pg_temp.as_named(pg_temp.u('fil'));
select throws_ok(pg_temp.new_req(224, 'oth', 'pending'), '42501', 'guard request: this change is reserved for an administrator', 'I5 DENY a service key naming a supervisor files a request in another user''s name (scoped_insert restated)');
select is((select count(*)::int from public.guard_requests where id in (pg_temp.q(221), pg_temp.q(223), pg_temp.q(224))), 0, 'I5: none of the three refused service-key INSERTs wrote a row');
reset role;

-- ---- U1 / U3 / U4 / U5 / U6 / U7 / U8 / U10: UPDATE by a restricted admin ----
set local role authenticated;
select pg_temp.as_user(pg_temp.u('rst'));
select throws_ok(pg_temp.upd(230, format($s$ status = 'approved', approved_by = %L, approved_at = now() $s$, pg_temp.u('rst'))), '42501', 'guard request: this change needs Deployment edit access', 'U1 DENY restricted admin approves a pending request by a direct UPDATE (twin: the editor allow at request 11)');
select throws_ok(pg_temp.upd(231, format($s$ status = 'flagged', flagged_by = %L, flagged_at = now() $s$, pg_temp.u('rst'))), '42501', 'guard request: this change needs Deployment edit access', 'U1 DENY restricted admin flags a pending request');
select throws_ok(pg_temp.upd(232, $s$ status = 'pending', flagged_at = null, flagged_by = null $s$), '42501', 'guard request: this change needs Deployment edit access', 'U1 DENY restricted admin un-flags a request another user filed (twin: the editor allow at request 14)');
select pg_temp.as_user(pg_temp.u('rsc'));
select throws_ok(pg_temp.upd(230, format($s$ status = 'approved', approved_by = %L, approved_at = now() $s$, pg_temp.u('rsc'))), '42501', 'guard request: this change needs Deployment edit access', 'U1 DENY the Deployment-write-restricted admin cannot approve either');
select pg_temp.as_user(pg_temp.u('rst'));
select is(pg_temp.st(230) || ' ' || pg_temp.st(231) || ' ' || pg_temp.st(232), 'pending|-10|-|false|-|false|false|false|- pending|-10|-|false|-|false|false|false|- flagged|-10|-|false|-|false|false|true|-', 'U1: every refused write left its request exactly as it was');
-- U3: forging "original filer" first, then un-flagging
select throws_ok(pg_temp.upd(233, format($s$ filing_supervisor_id = %L $s$, pg_temp.u('rst'))), '42501', 'guard request: this change needs Deployment edit access', 'U3 DENY restricted admin takes over filing_supervisor_id of another user''s flagged request');
select throws_ok(pg_temp.upd(233, $s$ status = 'pending', flagged_at = null, flagged_by = null $s$), '42501', 'guard request: this change needs Deployment edit access', 'U3 DENY ... and the un-flag that follows still fails (the filer was never changed)');
select is(pg_temp.st(233), 'flagged|-10|-|false|-|false|false|true|-', 'U3: the request is still flagged');
-- U4: the original filer resubmits their own flagged request
select lives_ok(pg_temp.upd(234, $s$ status = 'pending', flagged_at = null, flagged_by = null $s$), 'U4 ALLOW restricted admin who is the original filer resubmits their own flagged request');
select is(pg_temp.st(234), 'pending|-10|-|false|-|false|false|false|-', 'U4: ... pending, flag cleared');
-- U5: reopening a cancelled request
select throws_ok(pg_temp.upd(235, $s$ status = 'pending' $s$), '42501', 'guard request: this change needs Deployment edit access', 'U5 DENY restricted admin reopens a cancelled request (cancelled -> pending)');
select throws_ok(pg_temp.upd(235, format($s$ status = 'approved', approved_by = %L, approved_at = now() $s$, pg_temp.u('rst'))), '42501', 'guard request: this change needs Deployment edit access', 'U5 DENY ... or cancelled -> approved');
select lives_ok(pg_temp.upd(236, format($s$ status = 'cancelled', cancelled_at = now(), cancelled_by = %L, cancelled_actor_role = 'admin' $s$, pg_temp.u('rst'))), 'U5 ALLOW twin: restricted admin cancels a pending request (the app lets any admin cancel)');
-- U6: cancel and undo stay open
select lives_ok(pg_temp.upd(237, format($s$ status = 'cancelled', cancelled_at = now(), cancelled_by = %L, cancelled_actor_role = 'admin' $s$, pg_temp.u('rst'))), 'U6 ALLOW restricted admin cancels an approved (unlinked) request');
select lives_ok(pg_temp.upd(238, $s$ status = 'pending', approved_at = null, approved_by = null $s$), 'U6 ALLOW restricted admin undoes an approval');
select lives_ok(pg_temp.upd(239, $s$ status = 'pending' $s$), 'U6 ALLOW restricted admin undoes an approval sending ONLY status (F6: the stamp trigger nulls approved_* after this guard, so the old values are still on NEW here)');
select pg_temp.as_user(pg_temp.u('adm'));
select lives_ok(pg_temp.upd(240, $s$ status = 'pending' $s$), 'U6 ALLOW the editor''s identical status-only undo');
select is(pg_temp.st(239) || ' ' || pg_temp.st(238), pg_temp.st(240) || ' ' || pg_temp.st(240), 'U6: the restricted undos end exactly like the editor''s (pending, approval cleared)');
select is(pg_temp.st(240), 'pending|-10|-|false|-|false|false|false|-', 'U6: ... and that state is pending with approved_by cleared');
select pg_temp.as_user(pg_temp.u('rst'));
-- U7: one column each on an approved vacation
select throws_ok(pg_temp.upd(241, format($s$ subject_guard_id = %L $s$, pg_temp.g(2))), '42501', 'guard request: this change needs Deployment edit access', 'U7 DENY restricted admin re-points subject_guard_id of an approved request');
select throws_ok(pg_temp.upd(241, $s$ detachment_id = 'c7c7c7c7-0000-4000-8000-000000000002' $s$), '42501', 'guard request: this change needs Deployment edit access', 'U7 DENY ... detachment_id');
select throws_ok(pg_temp.upd(241, $s$ start_date = pg_temp.today() + 9 $s$), '42501', 'guard request: this change needs Deployment edit access', 'U7 DENY ... start_date (twin: the editor allow at request 11)');
select throws_ok(pg_temp.upd(241, $s$ end_date = pg_temp.today() + 10 $s$), '42501', 'guard request: this change needs Deployment edit access', 'U7 DENY ... end_date');
select throws_ok(pg_temp.upd(241, $s$ request_type = 'transfer' $s$), '42501', 'guard request: this change needs Deployment edit access', 'U7 DENY ... request_type');
select throws_ok(pg_temp.upd(241, $s$ admin_assigned_detachment_id = 'c7c7c7c7-0000-4000-8000-000000000002' $s$), '42501', 'guard request: this change needs Deployment edit access', 'U7 DENY ... admin_assigned_detachment_id');
select throws_ok(pg_temp.upd(241, $s$ admin_note = 'x' $s$), '42501', 'guard request: this change needs Deployment edit access', 'U7 DENY ... admin_note');
select is(pg_temp.st(241), 'approved|-10|-|true|-|false|false|false|-', 'U7: the approved request is exactly as it was');
-- U8: the posting input (the movement link)
select throws_ok(pg_temp.upd(242, $s$ materialized_movement_id = (select id from mv) $s$), '42501', 'guard request: this change needs Deployment edit access', 'U8 DENY restricted admin links a movement to an approved unlinked request (a forged "already materialized")');
select throws_ok(pg_temp.upd(243, $s$ materialized_movement_id = (select id from mv) $s$), '42501', 'guard request: this change needs Deployment edit access', 'U8 DENY ... replaces the link of a linked approved request');
select throws_ok(pg_temp.upd(243, $s$ materialized_movement_id = null $s$), '42501', 'guard request: this change needs Deployment edit access', 'U8 DENY ... clears the link of a linked approved request (hiding a posting)');
select is(pg_temp.st(242) || ' ' || pg_temp.st(243), 'approved|-10|-|true|-|false|false|false|- approved|-10|-|true|-|false|true|false|-', 'U8: 242 is still unlinked and 243 still linked');
-- U10: dates / reason only on a request the caller filed
select throws_ok(pg_temp.upd(244, $s$ start_date = pg_temp.today() + 1, end_date = pg_temp.today() + 2 $s$), '42501', 'guard request: this change needs Deployment edit access', 'U10 DENY restricted admin edits the dates of a pending request another user filed');
select lives_ok(pg_temp.upd(245, $s$ start_date = pg_temp.today() + 1, end_date = pg_temp.today() + 2 $s$), 'U10 ALLOW twin: the same edit of a pending request they filed themselves');
select is(pg_temp.st(244) || ' ' || pg_temp.st(245), 'pending|-10|-|false|-|false|false|false|- pending|1|-|false|-|false|false|false|-', 'U10: only their own request changed');
reset role;

-- ---- U11 / N1 / N2: a service key that names a user is that user ----
set local role service_role;
select pg_temp.as_named(pg_temp.u('oth'));
select throws_ok(pg_temp.upd(246, format($s$ status = 'approved', approved_by = %L, approved_at = now() $s$, pg_temp.u('oth'))), '42501', 'guard request: this change is reserved for an administrator', 'U11 DENY a supervisor who is not the filer approves another''s request: the OLD filer message (twin: the filer deny A0(a) above)');
select throws_ok(pg_temp.upd(247, format($s$ status = 'cancelled', cancelled_at = now(), cancelled_by = %L, cancelled_actor_role = 'supervisor' $s$, pg_temp.u('oth'))), '42501', 'guard request: this change is reserved for an administrator', 'N1 DENY a service key naming a supervisor cancels someone else''s request, well formed (scoped_update restated: service_role bypasses RLS)');
select pg_temp.as_named(pg_temp.u('fil'));
select lives_ok(format($s$ select public.guard_request_transition(%L, 'pending', %L::jsonb, '{"actor_role":"supervisor","reason":"no longer needed"}'::jsonb, '{}'::jsonb, null) $s$, pg_temp.q(248),
                  jsonb_build_object('status', 'cancelled', 'cancelled_at', now(), 'cancelled_by', pg_temp.u('fil'), 'cancelled_actor_role', 'supervisor')),
  'N1 ALLOW twin: a service key naming the filer cancels their own request through guard_request_transition');
select pg_temp.as_named(pg_temp.u('ina'));
select throws_ok(pg_temp.upd(249, format($s$ status = 'cancelled', cancelled_at = now(), cancelled_by = %L, cancelled_actor_role = 'admin' $s$, pg_temp.u('ina'))), '42501', 'guard request: this change is reserved for an administrator', 'N2 DENY a service key naming an inactive admin cancels (well-formed admin cancel: only the active check can refuse)');
select pg_temp.as_named(pg_temp.u('rst'));
select lives_ok(pg_temp.upd(250, format($s$ status = 'cancelled', cancelled_at = now(), cancelled_by = %L, cancelled_actor_role = 'admin' $s$, pg_temp.u('rst'))), 'N2 ALLOW a service key naming the restricted admin cancels (cancel stays open, as the app)');
select throws_ok(pg_temp.upd(251, format($s$ status = 'approved', approved_by = %L, approved_at = now() $s$, pg_temp.u('rst'))), '42501', 'guard request: this change needs Deployment edit access', 'N2 DENY ... but cannot approve');
select lives_ok(pg_temp.upd(252, $s$ status = 'pending', approved_at = null, approved_by = null $s$), 'N2 ALLOW ... and undoes an approval');
select pg_temp.as_named(pg_temp.u('adm'));
select lives_ok(pg_temp.upd(253, format($s$ status = 'approved', approved_by = %L, approved_at = now() $s$, pg_temp.u('adm'))), 'N2 ALLOW a service key naming the editor approves');
select is(pg_temp.st(246) || ' ' || pg_temp.st(247) || ' ' || pg_temp.st(249) || ' ' || pg_temp.st(251), 'pending|-10|-|false|-|false|false|false|- pending|-10|-|false|-|false|false|false|- pending|-10|-|false|-|false|false|false|- pending|-10|-|false|-|false|false|false|-', 'U11 / N1 / N2: every refused service-key write left its request pending');
reset role;
-- U11 on the authenticated side: RLS scoped_update shows a non-filer supervisor no row to update, so the write changes nothing (no error)
set local role authenticated;
select pg_temp.as_user(pg_temp.u('oth'));
select lives_ok(pg_temp.upd(246, format($s$ status = 'approved', approved_by = %L, approved_at = now() $s$, pg_temp.u('oth'))), 'U11 an authenticated supervisor who is not the filer: the UPDATE matches no row (RLS) and raises nothing');
reset role;
select is(pg_temp.st(246), 'pending|-10|-|false|-|false|false|false|-', 'U11: ... and the request is still pending');

-- ---- N3: the system is untouched ----
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select lives_ok(pg_temp.upd(254, format($s$ status = 'approved', approved_by = %L, approved_at = now() $s$, pg_temp.u('adm'))), 'N3 ALLOW service_role without a sub approves by a direct UPDATE');
select lives_ok(pg_temp.upd(255, $s$ status = 'pending' $s$), 'N3 ALLOW ... reopens a cancelled request');
select lives_ok(pg_temp.upd(256, $s$ materialized_movement_id = (select id from mv) $s$), 'N3 ALLOW ... sets a movement link');
reset role;
select set_config('request.jwt.claims', '', true);
select lives_ok(pg_temp.upd(257, format($s$ status = 'approved', approved_by = %L, approved_at = now() $s$, pg_temp.u('adm'))), 'N3 ALLOW the owner connection (no claims) approves by a direct UPDATE');
select lives_ok(pg_temp.upd(258, $s$ status = 'pending' $s$), 'N3 ALLOW ... reopens a cancelled request');
select lives_ok(pg_temp.upd(259, $s$ materialized_movement_id = (select id from mv) $s$), 'N3 ALLOW ... sets a movement link');
-- (N3 reopen keeps cancelled_by: the system path writes only what it is given; the fixture cancelled 255 as fil)
select is(pg_temp.st(254) || ' ' || pg_temp.st(255) || ' ' || pg_temp.st(256), 'approved|-10|-|true|-|false|false|false|- pending|-10|-|false|-|false|false|false|fil approved|-10|-|true|-|false|true|false|-', 'N3: the three service_role writes landed');

-- ---- "system" is an allowlist, not "everything that is not authenticated" (#2647 PR A R2-B1) ----
-- claims alone never make the system: a service_role session whose claims say another role and carry no sub is judged like any non-admin caller
set local role service_role;
select set_config('request.jwt.claims', '{"role":"authenticated"}', true);
select throws_ok(pg_temp.upd(270, format($s$ status = 'approved', approved_by = %L, approved_at = now() $s$, pg_temp.u('adm'))), '42501', 'guard request: this change is reserved for an administrator', 'SYS DENY service_role with claims {"role":"authenticated"} and no sub cannot approve by a direct UPDATE (twin: N3, no-sub service_role claims)');
reset role;
-- and a claims-free SET ROLE authenticated is not the system either: RLS shows it no row, so nothing changes
set local role authenticated;
select set_config('request.jwt.claims', '', true);
select lives_ok(pg_temp.upd(271, format($s$ status = 'approved', approved_by = %L, approved_at = now() $s$, pg_temp.u('adm'))), 'SYS authenticated with no claims: the approving UPDATE matches no row and raises nothing');
reset role;
select is(pg_temp.st(270) || ' ' || pg_temp.st(271), 'pending|-10|-|false|-|false|false|false|- pending|-10|-|false|-|false|false|false|-', 'SYS: neither claims-only session approved anything');

-- ---- X1: DELETE of a request by a service key that names a user ----
set local role service_role;
select pg_temp.as_named(pg_temp.u('oth'));
select throws_ok(format('delete from public.guard_requests where id = %L', pg_temp.q(260)), '42501', 'guard request: not allowed', 'X1 DENY a service key naming the supervisor who owns the request deletes it (bypassing admin_delete)');
select pg_temp.as_named(pg_temp.u('ina'));
select throws_ok(format('delete from public.guard_requests where id = %L', pg_temp.q(261)), '42501', 'guard request: not allowed', 'X1 DENY a service key naming an inactive admin deletes a request');
select is(pg_temp.keep(260) || ' ' || pg_temp.keep(261), '1|1|true 1|1|true', 'X1: both refused deletes left the request, its audit row and its vote rows');
select pg_temp.as_named(pg_temp.u('rst'));
select lives_ok(format('delete from public.guard_requests where id = %L', pg_temp.q(262)), 'X1 ALLOW a service key naming a (restricted) admin deletes a request (admin_delete is any active admin, as today)');
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select lives_ok(format('delete from public.guard_requests where id = %L', pg_temp.q(263)), 'X1 ALLOW service_role without a sub deletes a request (the system)');
reset role;
set local role authenticated;
select pg_temp.as_user(pg_temp.u('rst'));
select lives_ok(format('delete from public.guard_requests where id = %L', pg_temp.q(264)), 'X1 ALLOW authenticated restricted admin deletes a request (admin_delete unchanged)');
reset role;
select is((select count(*)::int from public.guard_requests where id in (pg_temp.q(262), pg_temp.q(263), pg_temp.q(264))), 0, 'X1: the three allowed deletes removed their requests');

-- ===== #2647 PR B round 1 (R1-B3 / R1-B4 / R1-B7 / R1-B9) ======================================================================
reset role;
select set_config('request.jwt.claims', '', true);
insert into public.employees (id, employee_type, status, detachment_id) values (pg_temp.g(287), 'guard', 'on_duty', 'c7c7c7c7-0000-4000-8000-000000000001');
select pg_temp.mk(v.n, v.s) from (values (280, 'pending'), (281, 'pending'), (282, 'pending'), (283, 'approved'), (284, 'approved'), (285, 'pending'), (286, 'pending')) v(n, s);
select public.materialize_one_request(pg_temp.q(283));   -- 283 / 284 carry a movement link (R1-B4)
select public.materialize_one_request(pg_temp.q(284));
select pg_temp.mk(288, 'pending');   -- R2-B5: cancelled with cancelled_at set and cancelled_by NULL

-- R1-B3: a service_role session whose claims say another role and carry no sub names no user: it must not reach the filer rules (which only RLS tied to the filer, and service_role bypasses RLS)
set local role service_role;
select set_config('request.jwt.claims', '{"role":"authenticated"}', true);
select throws_ok(pg_temp.upd(280, $s$ start_date = pg_temp.today() + 1, end_date = pg_temp.today() + 2 $s$), '42501', 'guard request: this change is reserved for an administrator', 'R1-B3 DENY service_role with claims {"role":"authenticated"} and no sub edits the dates of another filer''s pending request (twin: the system edit below)');
select throws_ok(pg_temp.upd(281, $s$ reason = 'forged' $s$), '42501', 'guard request: this change is reserved for an administrator', 'R1-B3 DENY ... edits the reason of another filer''s pending request');
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select lives_ok(pg_temp.upd(282, $s$ start_date = pg_temp.today() + 1, end_date = pg_temp.today() + 2 $s$), 'R1-B3 ALLOW twin: service_role with no sub and service_role claims (the system) edits the same columns');
reset role;
select is(pg_temp.st(280) || ' ' || pg_temp.st(281), 'pending|-10|-|false|-|false|false|false|- pending|-10|-|false|-|false|false|false|-', 'R1-B3: both refused edits left their requests as they were');

-- R1-B4: a request that links a posted movement is deleted only by a Deployment editor (a service key naming a restricted admin bypasses admin_delete)
set local role service_role;
select pg_temp.as_named(pg_temp.u('rst'));
select throws_ok(format('delete from public.guard_requests where id = %L', pg_temp.q(283)), '42501', 'guard request: a request that links a posted movement can only be deleted by a Deployment editor', 'R1-B4 DENY a service key naming a restricted admin deletes a request that links a posted movement (twin: the editor below, and X1''s unlinked allow)');
-- #3254: 284 is approved, so its delete needs a movement that is no longer in force: cancel it as the owner (the replication-role technique of licence_guard_request_override T24; the invalidation triggers stay out of it)
reset role;
set local session_replication_role = replica;
update public.guard_movement_reports set review_status = 'cancelled' where id = (select materialized_movement_id from public.guard_requests where id = pg_temp.q(284));
set local session_replication_role = origin;
set local role service_role;
select pg_temp.as_named(pg_temp.u('adm'));
select lives_ok(format('delete from public.guard_requests where id = %L', pg_temp.q(284)), 'R1-B4 ALLOW twin: a service key naming the editor deletes a request that links a posted movement (its movement no longer in force, #3254)');
reset role;
select is((select count(*)::text from public.guard_requests where id = pg_temp.q(283)) || ' ' || (select count(*)::text from public.guard_requests where id = pg_temp.q(284)), '1 0', 'R1-B4: the refused delete left its request, the allowed one removed its own');

-- #3254: an approved request whose movement is in force is not deleted by a named session, even the Deployment editor's (a service key bypasses admin_delete); the system still deletes it (FK cascades, the detachment merge)
select pg_temp.mk(500, 'approved'); select pg_temp.mk(501, 'approved');
select public.materialize_one_request(pg_temp.q(500));
select public.materialize_one_request(pg_temp.q(501));
set local role service_role;
select pg_temp.as_named(pg_temp.u('adm'));
select throws_ok(format('delete from public.guard_requests where id = %L', pg_temp.q(500)), '42501', 'guard request: a request whose movement is in force cannot be deleted; use Cancel / Undo approval in the app', '#3254 DENY a service key naming the editor deletes an approved request whose linked movement is in force');
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select lives_ok(format('delete from public.guard_requests where id = %L', pg_temp.q(501)), '#3254 ALLOW twin: service_role with no sub (the system) deletes the same kind of request');
reset role;
select is((select count(*)::text from public.guard_requests where id = pg_temp.q(500)) || ' ' || (select count(*)::text from public.guard_requests where id = pg_temp.q(501)), '1 0', '#3254: the refused delete left its request, the system delete removed its own');

-- R1-B7: the restricted cancel edge stamps the caller: cancelled_at set and cancelled_by = the caller
set local role authenticated;
select pg_temp.as_user(pg_temp.u('rst'));
select throws_ok(pg_temp.upd(285, format($s$ status = 'cancelled', cancelled_at = now(), cancelled_by = %L, cancelled_actor_role = 'admin' $s$, pg_temp.u('oth'))), '42501', 'guard request: this change needs Deployment edit access', 'R1-B7 DENY restricted admin cancels stamping ANOTHER user as cancelled_by (twin: the U5 allow, cancelled_by = the caller)');
select throws_ok(pg_temp.upd(286, format($s$ status = 'cancelled', cancelled_by = %L, cancelled_actor_role = 'admin' $s$, pg_temp.u('rst'))), '42501', 'guard request: this change needs Deployment edit access', 'R1-B7 DENY ... or cancels with no cancelled_at');
-- R2-B5: a NULL cancelled_by made the caller comparison NULL, so the refusal never fired
select throws_ok(pg_temp.upd(288, $s$ status = 'cancelled', cancelled_at = now(), cancelled_by = null, cancelled_actor_role = 'admin' $s$), '42501', 'guard request: this change needs Deployment edit access', 'R2-B5 DENY restricted admin cancels with cancelled_at set and cancelled_by NULL (twin: the U5 allow, cancelled_by = the caller)');
-- R1-B9: a restricted admin's INSERT gets the server clock, like the filer's (the editor's back-dated insert at request 43 stays allowed)
select lives_ok(pg_temp.new_req(287, 'rst', 'pending', ', filed_at, created_at', ', now() - interval ''30 days'', now() - interval ''31 days'''), 'R1-B9 ALLOW restricted admin files a pending request that names back-dated filed_at / created_at');
reset role;
select is(pg_temp.st(285) || ' ' || pg_temp.st(286), 'pending|-10|-|false|-|false|false|false|- pending|-10|-|false|-|false|false|false|-', 'R1-B7: neither refused cancel changed its request');
select is(pg_temp.st(288), 'pending|-10|-|false|-|false|false|false|-', 'R2-B5: the refused cancel left its request as it was');
select is((select filed_at = now() and created_at = now() from public.guard_requests where id = pg_temp.q(287)), true, 'R1-B9 DENY: ... but the trigger overwrote both with now() (twin: the editor keeps its back-dated values at request 43)');

select * from finish();
rollback;
