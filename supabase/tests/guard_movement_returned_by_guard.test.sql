-- Proof for the write-once, self-only guard on guard_movement_reports.returned_by (PR 4b, migration E, X2: 20261118120400_bulk_undo_lock_order_relief_rls.sql),
-- executed as the REAL session roles (`set local role` + request.jwt.claims) on the replayed schema. Run by `supabase test db`.
--
-- Why: the statistics (compute_deployment_stats, migration D) treat a Return-now flip as FILED when the flip's actor equals the loan's returned_by. A
-- signed-in admin could therefore PATCH returned_by (raw PostgREST) to another account, or erase it, and move who the report says returned a loan.
-- The guard is a BEFORE INSERT OR UPDATE OF returned_by, returned_at trigger (guard_movement_reports_guard_returned_by, SECURITY INVOKER, branching on current_user
-- like detachments_guard_sa_columns; a JWT-role test cannot work because gm_return_borrowed is INVOKER and writes the admin's own uid in the admin's
-- session). For a session role (authenticated / anon):
--   UPDATE: a changed returned_by is allowed ONLY from NULL to the caller's own auth.uid() AND only in the same UPDATE that takes returned_at from NULL to
--     a value (what both writing branches of gm_return_borrowed do); anything else (another account, a replacement, a clear, a self-stamp of an open loan
--     or of an already-returned one) = 42501.
--   UPDATE (R2-F1): returned_at is WRITE-ONCE as well: once set, a session role cannot clear or move it (42501), else a self-stamped return could be
--     re-opened by a returned_at-only PATCH, leaving an OPEN loan with returned_by = A that every other admin's Return now would then hit as 42501.
--     NULL -> a value on an open loan (what the nightly job writes) stays allowed.
--   INSERT: returned_by must be NULL (any value, even the caller's own uid, = 42501): a supervisor can insert a pending report (RLS 'gmv: insert own' checks
--     only submitted_by), and a pre-stamped row would make every later admin Return now fail the write-once rule.
--     INSERT (R3-F2): returned_at must be NULL as well (42501): a loan filed already closed could never be re-opened or corrected by an admin.
-- Definer contexts (cron_return_due_borrowed, current_user = its owner), service_role and the migration connection are not restricted.
-- A raw PATCH of returned_by = self on an open loan (returned_at stays NULL) is refused, so the stamp cannot be set without the loan being closed.
--
--   1. shape and grants of the trigger and its function
--   2. session-role denials / allowances (UPDATE and INSERT), nothing changes on a refusal
--   3. the real writers: gm_return_borrowed (returned and stamped), the real cron_return_due_borrowed(), service_role, a definer function
--   4. writer inventory tripwire (catalog scan: which public functions mention returned_by; the allowlist of gm_updatable_columns excludes it)
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(80);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('a9a9a9a9-0000-4000-8000-0000000000a1', 'pgtap-rbg-admin@pgtap.invalid',  'authenticated', 'authenticated'),
  ('a9a9a9a9-0000-4000-8000-0000000000a2', 'pgtap-rbg-admin2@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active' where id in ('a9a9a9a9-0000-4000-8000-0000000000a1', 'a9a9a9a9-0000-4000-8000-0000000000a2');
insert into public.clients (id, name) values ('c9c9c9c9-0000-4000-8000-000000000001', 'pgTAP RBG Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d9d9d9d9-0000-4000-8000-000000000001', 'pgTAP RBG Host', 'NCR', 'Pgtap City', 'c9c9c9c9-0000-4000-8000-000000000001', '2025-01-01'),
  ('d9d9d9d9-0000-4000-8000-000000000002', 'pgTAP RBG Home', 'NCR', 'Pgtap City', 'c9c9c9c9-0000-4000-8000-000000000001', '2025-01-01');

create function pg_temp.g(n int)   returns uuid language sql immutable as $f$ select ('e9e9e9e9-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.lid(n int) returns uuid language sql immutable as $f$ select ('f9f9f9f9-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.as_user(p_sub text) returns void language sql as $f$
  select set_config('request.jwt.claims', '{"sub":"' || p_sub || '","role":"authenticated"}', true)
$f$;
create function pg_temp.as_a() returns void language sql as $f$ select pg_temp.as_user('a9a9a9a9-0000-4000-8000-0000000000a1') $f$;
create function pg_temp.as_b() returns void language sql as $f$ select pg_temp.as_user('a9a9a9a9-0000-4000-8000-0000000000a2') $f$;
-- guard n, borrowed at the host; its loan n: an open, applied, DUE on_duty_borrowed loan from home (prior_status on_duty) to host
create function pg_temp.mk(n int, p_status text default 'borrowed') returns void language sql as $f$
  insert into public.employees (id, employee_type, status, detachment_id) values (pg_temp.g(n), 'guard', p_status,
         case when p_status = 'borrowed' then 'd9d9d9d9-0000-4000-8000-000000000001'::uuid else 'd9d9d9d9-0000-4000-8000-000000000002'::uuid end);
  insert into public.guard_movement_reports
    (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, prior_status,
     prior_detachment_id, borrowed_to_detachment_id, expected_return)
  values (pg_temp.lid(n), 'a9a9a9a9-0000-4000-8000-0000000000a1', pg_temp.g(n), 'd9d9d9d9-0000-4000-8000-000000000002', 'on_duty_borrowed',
          date '2019-12-01', 'borrowed', true, 'on_duty', 'd9d9d9d9-0000-4000-8000-000000000002', 'd9d9d9d9-0000-4000-8000-000000000001', date '2020-01-01')
$f$;
create function pg_temp.by(n int) returns text language sql as $f$ select coalesce(returned_by::text, '-') from public.guard_movement_reports where id = pg_temp.lid(n) $f$;
create temp table t_r(k text primary key, reply jsonb);
grant all on t_r to authenticated, service_role, anon;
-- a SECURITY DEFINER helper (owner = the migration role): a definer context is not restricted by the guard
create function pg_temp.definer_set(p_id uuid, p_by uuid) returns void language sql security definer as $f$
  update public.guard_movement_reports set returned_by = p_by where id = p_id
$f$;
create function pg_temp.definer_set_at(p_id uuid, p_at timestamptz) returns void language sql security definer as $f$
  update public.guard_movement_reports set returned_at = p_at where id = p_id
$f$;
select pg_temp.mk(1); select pg_temp.mk(2); select pg_temp.mk(3); select pg_temp.mk(4); select pg_temp.mk(5); select pg_temp.mk(6);
select pg_temp.mk(7); select pg_temp.mk(8, 'on_duty'); select pg_temp.mk(9); select pg_temp.mk(10);

-- ===== 1. shape and grants =================================================================================================
select has_function('public', 'guard_movement_reports_guard_returned_by', array[]::text[], 'the trigger function exists');
select is((select prorettype::regtype::text from pg_proc where oid = 'public.guard_movement_reports_guard_returned_by()'::regprocedure), 'trigger', 'it returns trigger');
select is((select prosecdef from pg_proc where oid = 'public.guard_movement_reports_guard_returned_by()'::regprocedure), false,
          'it is SECURITY INVOKER (current_user is the role of the writing statement: authenticated for a PostgREST write and for gm_return_borrowed, the owner inside a definer function)');
select is((select proconfig from pg_proc where oid = 'public.guard_movement_reports_guard_returned_by()'::regprocedure), array['search_path=public, pg_temp'], 'search_path is pinned (public, pg_temp)');
select is((select array_agg(distinct pg_get_userbyid(a.grantee)::text order by pg_get_userbyid(a.grantee)::text)
             from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.guard_movement_reports_guard_returned_by()'::regprocedure),
          array['postgres', 'service_role'], 'EXECUTE: the owner and service_role only (born closed: nothing for PUBLIC, anon, authenticated)');
select is((select count(*)::int from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
            where p.oid = 'public.guard_movement_reports_guard_returned_by()'::regprocedure and a.grantee = 0), 0, 'PUBLIC has no EXECUTE');
select is((select count(*)::int from pg_trigger where tgrelid = 'public.guard_movement_reports'::regclass and not tgisinternal
              and tgfoid = 'public.guard_movement_reports_guard_returned_by()'::regprocedure), 1, 'exactly one trigger uses the function');
select alike((select pg_get_triggerdef(oid) from pg_trigger where tgrelid = 'public.guard_movement_reports'::regclass and not tgisinternal
                and tgfoid = 'public.guard_movement_reports_guard_returned_by()'::regprocedure),
            '% BEFORE INSERT OR UPDATE OF returned_by, returned_at ON public.guard_movement_reports FOR EACH ROW EXECUTE FUNCTION guard_movement_reports_guard_returned_by()',
            'the trigger is BEFORE INSERT OR UPDATE OF returned_by, returned_at, FOR EACH ROW');
select is((select tgenabled::text from pg_trigger where tgfoid = 'public.guard_movement_reports_guard_returned_by()'::regprocedure and not tgisinternal), 'O', 'the trigger is enabled (origin)');

-- ===== 2a. session roles cannot write the table at all (#2900 PR 8) ===========================================================
-- authenticated / anon hold SELECT only: every direct write is a 42501 at the privilege check, before the trigger below can run, and the row stays as it was.
-- The only session path that stamps returned_by is gm_return_borrowed (DEFINER, section 3).
set local role authenticated;
select pg_temp.as_a();
select throws_ok($$ update public.guard_movement_reports set returned_by = 'a9a9a9a9-0000-4000-8000-0000000000a1' where id = pg_temp.lid(1) $$,
                 '42501', 'permission denied for table guard_movement_reports', 'PR 8: a direct UPDATE of returned_by by a Deployment editor is refused (42501)');
select throws_ok($$ update public.guard_movement_reports set returned_at = now() where id = pg_temp.lid(1) $$,
                 '42501', 'permission denied for table guard_movement_reports', 'PR 8: a direct UPDATE of returned_at by a Deployment editor is refused (42501)');
select throws_ok($$ insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status)
                    values (pg_temp.lid(97), 'a9a9a9a9-0000-4000-8000-0000000000a1', pg_temp.g(9), 'd9d9d9d9-0000-4000-8000-000000000002', 'on_duty_borrowed', date '2026-11-07', 'pending') $$,
                 '42501', 'permission denied for table guard_movement_reports', 'PR 8: a direct INSERT by a Deployment editor is refused (42501)');
set local role anon;
select throws_ok($$ update public.guard_movement_reports set returned_by = 'a9a9a9a9-0000-4000-8000-0000000000a1' where id = pg_temp.lid(1) $$,
                 '42501', 'permission denied for table guard_movement_reports', 'PR 8: anon cannot UPDATE returned_by (42501)');
reset role;
select is(pg_temp.by(1), '-', 'PR 8: the refused writes changed nothing (returned_by)');
select ok((select returned_at is null from public.guard_movement_reports where id = pg_temp.lid(1)) and not exists (select 1 from public.guard_movement_reports where id = pg_temp.lid(97)),
          'PR 8: the loan is still open and the refused INSERT did not land');

-- ===== 2b. the trigger as a second lock behind the privilege ======================================================================
-- The write guard is kept on purpose (rollback of PR 8 is ONE statement, GRANT INSERT, UPDATE, DELETE ... TO authenticated, and the policies are kept): this
-- section applies that rollback GRANT inside the transaction and proves the returned_by / returned_at rules still hold for a session role the day the
-- grant comes back (catches a rollback that would reopen a forged returned_by, which the statistics trust). It is revoked again below; everything rolls back anyway.
grant insert, update on public.guard_movement_reports to authenticated;
set local role authenticated;
select pg_temp.as_a();
-- UPDATE: another account's id from NULL
select throws_ok($$ update public.guard_movement_reports set returned_by = 'a9a9a9a9-0000-4000-8000-0000000000a2' where id = pg_temp.lid(1) $$,
                 '42501', 'returned_by may only be stamped with your own account, once', 'UPDATE NULL -> another account: 42501 with the fixed message');
select throws_ok($$ update public.guard_movement_reports set returned_by = 'a9a9a9a9-0000-4000-8000-0000000000ff' where id = pg_temp.lid(1) $$,
                 '42501', 'returned_by may only be stamped with your own account, once', 'UPDATE NULL -> an unknown account: 42501');
reset role;
select is(pg_temp.by(1), '-', 'the refused updates changed nothing');
set local role authenticated;
select pg_temp.as_a();
select lives_ok($$ update public.guard_movement_reports set returned_by = null where id = pg_temp.lid(1) $$, 'UPDATE NULL -> NULL (no change) is allowed');
-- R1-F1: a raw self-stamp on an OPEN loan (returned_at stays NULL) is refused
select throws_ok($$ update public.guard_movement_reports set returned_by = 'a9a9a9a9-0000-4000-8000-0000000000a1' where id = pg_temp.lid(1) $$,
                 '42501', 'returned_by may only be stamped with your own account, once', 'UPDATE NULL -> self WITHOUT returned_at on an open loan: 42501');
select throws_ok($$ update public.guard_movement_reports set returned_at = now(), returned_by = 'a9a9a9a9-0000-4000-8000-0000000000a2' where id = pg_temp.lid(1) $$,
                 '42501', 'returned_by may only be stamped with your own account, once', 'UPDATE returned_at NULL -> now() together with ANOTHER account: 42501');
reset role;
select is(pg_temp.by(1), '-', 'the refused self-stamp / foreign stamp changed nothing');
select ok((select returned_at is null from public.guard_movement_reports where id = pg_temp.lid(1)), 'and the loan is still open');
set local role authenticated;
select pg_temp.as_a();
select lives_ok($$ update public.guard_movement_reports set returned_at = now(), returned_by = 'a9a9a9a9-0000-4000-8000-0000000000a1' where id = pg_temp.lid(1) $$,
                'UPDATE NULL -> self TOGETHER with returned_at NULL -> now() is allowed (the shape of gm_return_borrowed''s writes)');
reset role;
select is(pg_temp.by(1), 'a9a9a9a9-0000-4000-8000-0000000000a1', 'the self-stamp took effect');
set local role authenticated;
select pg_temp.as_a();
select throws_ok($$ update public.guard_movement_reports set returned_by = 'a9a9a9a9-0000-4000-8000-0000000000a2' where id = pg_temp.lid(1) $$,
                 '42501', 'returned_by may only be stamped with your own account, once', 'UPDATE self -> another account: 42501 (write-once)');
select throws_ok($$ update public.guard_movement_reports set returned_by = null where id = pg_temp.lid(1) $$,
                 '42501', 'returned_by may only be stamped with your own account, once', 'UPDATE self -> NULL (clearing): 42501');
select lives_ok($$ update public.guard_movement_reports set returned_by = 'a9a9a9a9-0000-4000-8000-0000000000a1' where id = pg_temp.lid(1) $$,
                'UPDATE self -> self (the same value) is allowed: nothing changes');
select pg_temp.as_b();
select throws_ok($$ update public.guard_movement_reports set returned_by = 'a9a9a9a9-0000-4000-8000-0000000000a2' where id = pg_temp.lid(1) $$,
                 '42501', 'returned_by may only be stamped with your own account, once', 'a second admin cannot take over an existing stamp (self-only, write-once)');
reset role;
select is(pg_temp.by(1), 'a9a9a9a9-0000-4000-8000-0000000000a1', 'after all refusals the stamp is still the first admin');
-- R2-F1: returned_at is write-once for session roles: clearing it after a self-stamped return (which would re-open the loan with returned_by set and lock
-- every other admin out of Return now) or moving it is refused, for the stamper and for another admin alike
set local role authenticated;
select pg_temp.as_a();
select throws_ok($$ update public.guard_movement_reports set returned_at = null where id = pg_temp.lid(1) $$,
                 '42501', 'returned_at may not be changed once set', 'R2-F1: the stamping admin cannot clear returned_at after the return');
select throws_ok($$ update public.guard_movement_reports set returned_at = now() + interval '1 hour' where id = pg_temp.lid(1) $$,
                 '42501', 'returned_at may not be changed once set', 'R2-F1: nor move returned_at to another instant');
select pg_temp.as_b();
select throws_ok($$ update public.guard_movement_reports set returned_at = null where id = pg_temp.lid(1) $$,
                 '42501', 'returned_at may not be changed once set', 'R2-F1: another admin cannot clear it either');
reset role;
select is(pg_temp.by(1), 'a9a9a9a9-0000-4000-8000-0000000000a1', 'R2-F1: returned_by is unchanged after the refused re-open attempts');
select ok((select returned_at is not null from public.guard_movement_reports where id = pg_temp.lid(1)), 'R2-F1: and the loan is still closed (no open loan carrying a stamp)');
-- the second admin is not locked out: the closed loan answers already_returned, and any other open loan can still be returned by them
set local role authenticated;
select pg_temp.as_b();
insert into t_r values ('ret1b', public.gm_return_borrowed(pg_temp.lid(1)));
insert into t_r values ('ret10', public.gm_return_borrowed(pg_temp.lid(10)));
reset role;
select is((select reply->>'status' from t_r where k = 'ret1b'), 'already_returned', 'R2-F1: the second admin sees the closed loan as already_returned (no 42501)');
select is((select reply->>'status' from t_r where k = 'ret10'), 'returned', 'R2-F1: the second admin can still Return now on another open loan');
select is(pg_temp.by(10), 'a9a9a9a9-0000-4000-8000-0000000000a2', 'R2-F1: and the stamp on that loan is the second admin');
select is((select count(*)::int from public.guard_movement_reports where id in (select pg_temp.lid(n) from generate_series(1, 10) n) and returned_at is null and returned_by is not null), 0,
          'R2-F1: no fixture loan is open while carrying a returned_by stamp');
-- an UPDATE of returned_at alone (what the nightly job writes) fires the guard too (UPDATE OF returned_by, returned_at) but NULL -> a value on an open loan is allowed
set local role authenticated;
select pg_temp.as_a();
select lives_ok($$ update public.guard_movement_reports set returned_at = now() where id = pg_temp.lid(2) $$, 'an UPDATE of returned_at alone is not affected');
reset role;
select is(pg_temp.by(2), '-', 'returned_by stays NULL after a returned_at-only update');
-- R2-F1 (c): once set, even a returned_at-only change (no returned_by named) is refused for a session role
set local role authenticated;
select pg_temp.as_a();
select throws_ok($$ update public.guard_movement_reports set returned_at = now() + interval '1 day' where id = pg_temp.lid(2) $$,
                 '42501', 'returned_at may not be changed once set', 'R2-F1: a returned_at-only move on an already-returned loan: 42501');
select throws_ok($$ update public.guard_movement_reports set returned_at = null where id = pg_temp.lid(2) $$,
                 '42501', 'returned_at may not be changed once set', 'R2-F1: a returned_at-only clear on an already-returned loan: 42501');
reset role;
select ok((select returned_at is not null from public.guard_movement_reports where id = pg_temp.lid(2)), 'R2-F1: the loan stays closed');
-- INSERT
set local role authenticated;
select pg_temp.as_a();
select throws_ok($$ insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, returned_by)
                    values (pg_temp.lid(91), 'a9a9a9a9-0000-4000-8000-0000000000a1', pg_temp.g(9), 'd9d9d9d9-0000-4000-8000-000000000002', 'on_duty_borrowed', date '2026-11-01', 'pending',
                            'a9a9a9a9-0000-4000-8000-0000000000a2') $$,
                 '42501', 'returned_by may only be stamped with your own account, once', 'INSERT with another account''s returned_by: 42501');
-- R1-B1: even the caller's OWN uid is refused on INSERT (a pre-stamped pending report would make every admin Return now hit 42501)
select throws_ok($$ insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, returned_by)
                    values (pg_temp.lid(92), 'a9a9a9a9-0000-4000-8000-0000000000a1', pg_temp.g(9), 'd9d9d9d9-0000-4000-8000-000000000002', 'on_duty_borrowed', date '2026-11-02', 'pending',
                            'a9a9a9a9-0000-4000-8000-0000000000a1') $$,
                 '42501', 'returned_by may only be stamped with your own account, once', 'INSERT with the caller''s OWN returned_by: 42501 (INSERT must be NULL)');
select lives_ok($$ insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status)
                   values (pg_temp.lid(93), 'a9a9a9a9-0000-4000-8000-0000000000a1', pg_temp.g(9), 'd9d9d9d9-0000-4000-8000-000000000002', 'on_duty_borrowed', date '2026-11-03', 'pending') $$,
                'INSERT without returned_by is allowed (every normal filing)');
select lives_ok($$ insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, returned_by)
                   values (pg_temp.lid(94), 'a9a9a9a9-0000-4000-8000-0000000000a1', pg_temp.g(9), 'd9d9d9d9-0000-4000-8000-000000000002', 'on_duty_borrowed', date '2026-11-04', 'pending', null) $$,
                'INSERT with an explicit NULL returned_by is allowed');
-- R3-F2: a loan must not be born closed by a session role either (returned_at is write-once, and no admin could repair it afterwards)
select throws_ok($$ insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, returned_at)
                    values (pg_temp.lid(96), 'a9a9a9a9-0000-4000-8000-0000000000a1', pg_temp.g(9), 'd9d9d9d9-0000-4000-8000-000000000002', 'on_duty_borrowed', date '2026-11-06', 'pending',
                            now()) $$,
                 '42501', 'returned_at may not be set when a report is filed', 'R3-F2: INSERT carrying returned_at as a session role: 42501');
reset role;
select is((select count(*)::int from public.guard_movement_reports where id = pg_temp.lid(96)), 0, 'R3-F2: the refused born-closed INSERT did not land');
select is((select count(*)::int from public.guard_movement_reports where id in (pg_temp.lid(91), pg_temp.lid(92), pg_temp.lid(93), pg_temp.lid(94))), 2, 'two inserts landed (no returned_by, NULL), the two refused ones did not');
-- back to the PR 8 state: the simulated rollback GRANT is withdrawn
revoke insert, update on public.guard_movement_reports from authenticated;
select ok(not has_table_privilege('authenticated', 'public.guard_movement_reports', 'INSERT') and not has_table_privilege('authenticated', 'public.guard_movement_reports', 'UPDATE')
          and has_table_privilege('authenticated', 'public.guard_movement_reports', 'SELECT'),
          'PR 8: after the simulated rollback is withdrawn, authenticated holds SELECT only again');

-- ===== 3. the real writers =====================================================================================================
-- gm_return_borrowed (SECURITY INVOKER, runs as the admin's own session): restorable -> returned, writes returned_by = the admin
set local role authenticated;
select pg_temp.as_a();
insert into t_r values ('ret3', public.gm_return_borrowed(pg_temp.lid(3)));
reset role;
select is((select reply->>'status' from t_r where k = 'ret3'), 'returned', 'gm_return_borrowed still answers returned under the guard');
select is(pg_temp.by(3), 'a9a9a9a9-0000-4000-8000-0000000000a1', 'gm_return_borrowed wrote returned_by = the signed-in admin');
select ok((select returned_at is not null from public.guard_movement_reports where id = pg_temp.lid(3)), 'and returned_at');
-- not restorable (the guard is on duty already) -> stamped, still writes returned_by
set local role authenticated;
select pg_temp.as_b();
insert into t_r values ('ret8', public.gm_return_borrowed(pg_temp.lid(8)));
reset role;
select is((select reply->>'status' from t_r where k = 'ret8'), 'stamped', 'gm_return_borrowed still answers stamped under the guard');
select is(pg_temp.by(8), 'a9a9a9a9-0000-4000-8000-0000000000a2', 'the stamp path wrote returned_by = the second admin');
-- the real nightly job (SECURITY DEFINER): stamps returned_at only, returned_by stays NULL, no 42501
update public.guard_movement_reports set returned_at = '2000-01-01 00:00+00'
 where movement_type = 'on_duty_borrowed' and review_status = 'borrowed' and returned_at is null and guard_id <> all (select pg_temp.g(n) from generate_series(1, 10) n);
update public.guard_movement_reports set expected_return = date '2999-01-01' where guard_id in (select pg_temp.g(n) from generate_series(1, 10) n) and id <> pg_temp.lid(4);
set local role service_role;
insert into t_r select 'cron', to_jsonb(public.cron_return_due_borrowed());
reset role;
select ok((select (reply)::int >= 1 from t_r where k = 'cron'), 'the real cron_return_due_borrowed() ran and stamped at least the fixture loan');
select ok((select returned_at is not null and returned_by is null from public.guard_movement_reports where id = pg_temp.lid(4)), 'cron: the loan is stamped (returned_at) and returned_by stays NULL, without a guard error');
-- a raw self-stamp on a loan the cron already returned (OLD.returned_at is set, returned_by NULL) is refused (the guard behind the simulated rollback GRANT)
grant update on public.guard_movement_reports to authenticated;
set local role authenticated;
select pg_temp.as_a();
select throws_ok($$ update public.guard_movement_reports set returned_by = 'a9a9a9a9-0000-4000-8000-0000000000a1' where id = pg_temp.lid(4) $$,
                 '42501', 'returned_by may only be stamped with your own account, once', 'UPDATE NULL -> self on an already-returned loan (returned_at set): 42501');
reset role;
revoke update on public.guard_movement_reports from authenticated;
-- a definer context writing ANOTHER account is not restricted (the owner, current_user = postgres)
set local role authenticated;
select pg_temp.as_a();
select lives_ok($$ select pg_temp.definer_set(pg_temp.lid(5), 'a9a9a9a9-0000-4000-8000-0000000000a2') $$, 'a SECURITY DEFINER function may write any returned_by (current_user is its owner)');
reset role;
select is(pg_temp.by(5), 'a9a9a9a9-0000-4000-8000-0000000000a2', 'the definer write took effect');
-- service_role (the service client) and the migration connection are not restricted
set local role service_role;
select lives_ok($$ update public.guard_movement_reports set returned_by = 'a9a9a9a9-0000-4000-8000-0000000000a1' where id = pg_temp.lid(5) $$, 'service_role may replace an existing stamp');
select lives_ok($$ update public.guard_movement_reports set returned_by = null where id = pg_temp.lid(5) $$, 'service_role may clear a stamp');
reset role;
select is(pg_temp.by(5), '-', 'service_role cleared it');
set local role service_role;
select lives_ok($$ insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, returned_at)
                   values (pg_temp.lid(96), 'a9a9a9a9-0000-4000-8000-0000000000a1', pg_temp.g(9), 'd9d9d9d9-0000-4000-8000-000000000002', 'on_duty_borrowed', date '2026-11-06', 'pending',
                           now()) $$, 'R3-F2: service_role may INSERT a row carrying returned_at (repairs, imports)');
-- R3-F4: service_role and a definer context are the only repair path for a wrongly closed loan: they may change or clear a SET returned_at
-- (loan 2 is closed above); a later edit that ran the returned_at rule before the current_user test would break repairs and rollbacks
select lives_ok($$ update public.guard_movement_reports set returned_at = '2002-02-02 00:00+00' where id = pg_temp.lid(2) $$, 'R3-F4: service_role may MOVE returned_at on a closed loan');
select lives_ok($$ update public.guard_movement_reports set returned_at = null where id = pg_temp.lid(2) $$, 'R3-F4: service_role may CLEAR returned_at on a closed loan (re-open)');
reset role;
select ok((select returned_at is null from public.guard_movement_reports where id = pg_temp.lid(2)), 'R3-F4: service_role re-opened the loan');
update public.guard_movement_reports set returned_at = '2003-03-03 00:00+00' where id = pg_temp.lid(2);
set local role authenticated;
select pg_temp.as_a();
select lives_ok($$ select pg_temp.definer_set_at(pg_temp.lid(2), '2004-04-04 00:00+00') $$, 'R3-F4: a SECURITY DEFINER function may MOVE returned_at on a closed loan');
select lives_ok($$ select pg_temp.definer_set_at(pg_temp.lid(2), null) $$, 'R3-F4: a SECURITY DEFINER function may CLEAR returned_at on a closed loan');
reset role;
select ok((select returned_at is null from public.guard_movement_reports where id = pg_temp.lid(2)), 'R3-F4: the definer re-opened the loan');
set local role service_role;
select lives_ok($$ insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, returned_by)
                   values (pg_temp.lid(95), 'a9a9a9a9-0000-4000-8000-0000000000a1', pg_temp.g(9), 'd9d9d9d9-0000-4000-8000-000000000002', 'on_duty_borrowed', date '2026-11-05', 'pending',
                           'a9a9a9a9-0000-4000-8000-0000000000a2') $$, 'service_role may INSERT a row with any returned_by');
reset role;
-- the owner / migration connection (postgres, no role switch): not restricted either
select lives_ok($$ update public.guard_movement_reports set returned_by = 'a9a9a9a9-0000-4000-8000-0000000000a2' where id = pg_temp.lid(6) $$, 'the owner / migration connection (postgres, no set role) may write any value');
-- anon: no UPDATE grant at all, and the guard would refuse it as well (current_user anon is a session role)
set local role anon;
select throws_ok($$ update public.guard_movement_reports set returned_by = 'a9a9a9a9-0000-4000-8000-0000000000a2' where id = pg_temp.lid(7) $$, '42501', null, 'anon cannot write returned_by (42501)');
reset role;
select is(pg_temp.by(7), '-', 'anon changed nothing');

-- ===== 4. writer inventory (tripwire) =============================================================================================
-- Every public function whose body mentions returned_by. A NEW writer must be reviewed against the guard (a session-role function that writes
-- another account's id would be refused); the readers are listed so the set is exact. Update this list together with the migration header.
select is((select array_agg(p.proname::text order by p.proname) from pg_proc p
            where p.pronamespace = 'public'::regnamespace and p.prosrc like '%returned_by%'),
          array['gm_return_borrowed', 'gm_submit_movement', 'guard_movement_reports_guard_return_audit_link', 'guard_movement_reports_guard_returned_by'],
          'the public functions that mention returned_by: gm_return_borrowed (the only writer), gm_submit_movement (refuses the key as an owned column, never writes it), the returned_by guard and the return_status_audit_id guard (compute no longer reads it since 20261125120100)');
select ok((select not ('returned_by' = any (public.gm_updatable_columns())) and not ('returned_at' = any (public.gm_updatable_columns()))),
          'gm_commit_transition (cancel / revert / every transition) cannot write returned_by or returned_at: they are outside gm_updatable_columns()');
select is((select count(*)::int from pg_trigger t join pg_proc p on p.oid = t.tgfoid
            where t.tgrelid = 'public.guard_movement_reports'::regclass and not t.tgisinternal and p.prosrc like '%returned_by%'), 2,
          'exactly two triggers on guard_movement_reports reference returned_by (its own guard and the return_status_audit_id guard, which compares the audit actor with it)');
select ok((select p.prosrc like '%current_user%' and p.prosrc not like '%jwt%' from pg_proc p where p.oid = 'public.guard_movement_reports_guard_returned_by()'::regprocedure),
          'the guard branches on current_user (INVOKER guard, invariant 17) and not on a JWT claim');

select * from finish();
rollback;
