-- RLS proof for the guard_request_audit INSERT policy "actor_scoped_insert" (#2166; migration 20261208100000_guard_request_audit_insert_scope.sql),
-- executed as the REAL session roles (`set local role` + request.jwt.claims). Run by `supabase test db` (scripts/verify.mjs `db` step).
--
--   The old policy "authenticated_insert" admitted any active user, any request_id / actor_id / actor_role / reason. The new one admits a row only
--   when: the caller is active, actor_id = the caller, the reason is not the reserved 'materialization ...' wording, AND
--     * actor_role = 'admin'      and the caller is admin tier (any request), OR
--     * actor_role = 'supervisor' and to_status IN ('pending','cancelled'), the caller filed the request AND to_status = the request's CURRENT status
--       (#2218, migration 20261213100001: #2214 R1-B1 had to drop this binding while the status UPDATE and the audit INSERT were two calls; every
--       session writer now writes the row in the same transaction as its request write, so the binding is back).
--
-- R2-F1: occurred_at must equal now() (the column default), so a filer cannot back-date or future-date a row; proven by one ALLOW and two DENY twins.
-- TWIN RULE: every DENY row sits next to an asserted ALLOW twin that differs from it in exactly ONE column (or, for the request-state clauses, in
-- exactly one fact), so each clause is proven on its own and no deny can pass because of a second, unrelated defect in the row.
-- Also proven: the definer writers (materialize_one_request, cron_materialize_due_requests) still land their rows (RLS bypass by the table owner),
-- and the restore RPC gm_revert_request_bound (SECURITY DEFINER, #2900 PR 4) derives its own audit row: a forged actor / role key is refused 22023, a reserved reason 42501, and each refusal rolls the WHOLE restore back.
-- RESERVED_REASON_CASES (lib/guard-requests/__tests__/status-transitions.reserved-reason.test.ts) is mirrored in the reserved-reason section; the two
-- JS-superset-only rows (U+0085 / U+00A0 prefixes) are not asserted here because the SQL \s is locale dependent for them.
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(78);

insert into auth.users (id, email, aud, role) values
  ('c9c9c9c9-0000-4000-8000-0000000000a1', 'pgtap-ai-admin@pgtap.invalid',          'authenticated', 'authenticated'),
  ('c9c9c9c9-0000-4000-8000-0000000000a2', 'pgtap-ai-admin-inactive@pgtap.invalid', 'authenticated', 'authenticated'),
  ('c9c9c9c9-0000-4000-8000-0000000000a3', 'pgtap-ai-admin-filer@pgtap.invalid',    'authenticated', 'authenticated'),
  ('c9c9c9c9-0000-4000-8000-0000000000b1', 'pgtap-ai-filer@pgtap.invalid',          'authenticated', 'authenticated'),
  ('c9c9c9c9-0000-4000-8000-0000000000b2', 'pgtap-ai-other@pgtap.invalid',          'authenticated', 'authenticated'),
  ('c9c9c9c9-0000-4000-8000-0000000000b3', 'pgtap-ai-reader@pgtap.invalid',         'authenticated', 'authenticated'),
  ('c9c9c9c9-0000-4000-8000-0000000000a4', 'pgtap-ai-admin-editor@pgtap.invalid',   'authenticated', 'authenticated');
-- #2900 PR 0: the restore (gm_revert_request_bound) needs Deployment edit, so the admins that run restore ALLOW cases (a1, a3) carry the 'deployment' classification.
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active' where id = 'c9c9c9c9-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['admin'],      status = 'inactive' where id = 'c9c9c9c9-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active' where id = 'c9c9c9c9-0000-4000-8000-0000000000a3';
update public.profiles set roles = array['admin', 'super_admin'], status = 'active' where id = 'c9c9c9c9-0000-4000-8000-0000000000a4';   -- a Deployment editor: posting a request needs one (#2647); adm stays an unclassified admin for the RLS cases
update public.profiles set roles = array['supervisor'], status = 'active'   where id in ('c9c9c9c9-0000-4000-8000-0000000000b1', 'c9c9c9c9-0000-4000-8000-0000000000b2', 'c9c9c9c9-0000-4000-8000-0000000000b3');

insert into public.clients (id, name) values ('c9c9c9c9-0000-4000-8000-0000000000d1', 'pgTAP AI Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('c9c9c9c9-0000-4000-8000-000000000001', 'pgTAP AI Store', 'NCR', 'Pgtap City', 'c9c9c9c9-0000-4000-8000-0000000000d1', '2025-01-01');
-- b3 supervises the store (detachment_supervisors): it can READ b1's requests there but did not file them
insert into public.employees (id, employee_type, status, detachment_id, user_id)
values ('c9c9c9c9-0000-4000-8000-0000000000e3', 'guard', 'on_duty', 'c9c9c9c9-0000-4000-8000-000000000001', 'c9c9c9c9-0000-4000-8000-0000000000b3');
insert into public.detachment_supervisors (detachment_id, employee_id) values ('c9c9c9c9-0000-4000-8000-000000000001', 'c9c9c9c9-0000-4000-8000-0000000000e3');

create function pg_temp.u(p text) returns uuid language sql immutable as $f$
  select case p when 'adm' then 'c9c9c9c9-0000-4000-8000-0000000000a1' when 'inactive' then 'c9c9c9c9-0000-4000-8000-0000000000a2'
                when 'adf' then 'c9c9c9c9-0000-4000-8000-0000000000a3' when 'edt' then 'c9c9c9c9-0000-4000-8000-0000000000a4' when 'fil' then 'c9c9c9c9-0000-4000-8000-0000000000b1'
                when 'oth' then 'c9c9c9c9-0000-4000-8000-0000000000b2' when 'rd'  then 'c9c9c9c9-0000-4000-8000-0000000000b3' end::uuid
$f$;
create function pg_temp.g(n int) returns uuid language sql immutable as $f$ select ('e9e9e9e9-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.q(n int) returns uuid language sql immutable as $f$ select ('f9f9f9f9-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.today() returns date language sql as $f$ select (now() at time zone 'Asia/Manila')::date $f$;
-- a guard + a request n (VL, 10 days back so the cron never sees it) in status p_status filed by p_filer; approved ones carry the admin approver
create function pg_temp.mk(n int, p_status text, p_filer text, p_days int default -10) returns void language plpgsql as $f$
begin
  insert into public.employees (id, employee_type, status, detachment_id) values (pg_temp.g(n), 'guard', 'on_duty', 'c9c9c9c9-0000-4000-8000-000000000001');
  insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted,
                                     approved_by, approved_at)
  values (pg_temp.q(n), 'vacation_leave', p_status, pg_temp.g(n), pg_temp.u(p_filer), 'c9c9c9c9-0000-4000-8000-000000000001',
          pg_temp.today() + p_days, pg_temp.today() + p_days + 1, pg_temp.today() - 12,
          case when p_status = 'approved' then pg_temp.u('adm') end, case when p_status = 'approved' then now() end);
end $f$;
-- the INSERT statement for one audit row (a NULL argument becomes SQL NULL)
create function pg_temp.ins(p_req int, p_from text, p_to text, p_actor uuid, p_role text, p_reason text default null) returns text language sql as $f$
  select format('insert into public.guard_request_audit (request_id, from_status, to_status, actor_id, actor_role, reason) values (%L, %L, %L, %L, %L, %L)',
                pg_temp.q(p_req), p_from, p_to, p_actor, p_role, p_reason) $f$;
-- the filer's ALLOW A row with an explicit occurred_at expression (R2-F1)
create function pg_temp.ins_at(p_req int, p_at text, p_actor uuid) returns text language sql as $f$
  select format('insert into public.guard_request_audit (request_id, from_status, to_status, actor_id, actor_role, occurred_at) values (%L, null, ''pending'', %L, ''supervisor'', %s)',
                pg_temp.q(p_req), p_actor, p_at) $f$;
create function pg_temp.as_user(p_sub uuid) returns void language sql as $f$
  select set_config('request.jwt.claims', '{"sub":"' || p_sub || '","role":"authenticated"}', true)
$f$;
create function pg_temp.audit_rows(p_req int) returns int language sql as $f$ select count(*)::int from public.guard_request_audit where request_id = pg_temp.q(p_req) $f$;

select pg_temp.mk(1, 'pending',   'fil');   -- R1: filed by fil, pending
select pg_temp.mk(2, 'approved',  'fil');   -- R2: filed by fil, approved by adm
select pg_temp.mk(3, 'pending',   'oth');   -- R3: filed by oth
select pg_temp.mk(4, 'pending',   'rd');    -- R4: filed by rd
select pg_temp.mk(5, 'pending',   'adf');   -- R5: filed by an admin-tier user
select pg_temp.mk(6, 'cancelled', 'fil');   -- R6: filed by fil, already cancelled

-- ===== policy shape ================================================================================================================
select policies_are('public', 'guard_request_audit', array['actor_scoped_insert', 'scoped_read'], 'guard_request_audit has exactly actor_scoped_insert + scoped_read (the old authenticated_insert is gone)');
select policy_cmd_is('public', 'guard_request_audit', 'actor_scoped_insert', 'INSERT', 'actor_scoped_insert is the INSERT policy');
select policy_roles_are('public', 'guard_request_audit', 'actor_scoped_insert', array['authenticated'], 'actor_scoped_insert applies to authenticated only');

-- ===== filer (supervisor b1) =======================================================================================================
set local role authenticated;
select pg_temp.as_user(pg_temp.u('fil'));
-- site A (createRequest) and site B (edit in place) and the filer's own cancel are ALLOWED
select lives_ok(pg_temp.ins(1, null, 'pending', pg_temp.u('fil'), 'supervisor'), 'ALLOW A: filer, own request, NULL -> pending, supervisor row');
select lives_ok(pg_temp.ins(1, 'pending', 'pending', pg_temp.u('fil'), 'supervisor', 'edited in place'), 'ALLOW B: filer edit-in-place row (pending -> pending)');
select lives_ok(pg_temp.ins(6, 'pending', 'cancelled', pg_temp.u('fil'), 'supervisor', 'no longer needed'), 'ALLOW C: filer cancel row (request is now cancelled)');
-- DENY, each one column away from ALLOW A (R1, pending, fil, supervisor)
select throws_ok(pg_temp.ins(1, null, 'pending', pg_temp.u('oth'), 'supervisor'), '42501', null, 'DENY actor_id = another user (twin A: actor_id)');
select throws_ok(pg_temp.ins(1, null, 'pending', null, 'supervisor'), '42501', null, 'DENY actor_id NULL (twin A: actor_id)');
select throws_ok(pg_temp.ins(1, null, 'pending', pg_temp.u('fil'), 'cron'), '42501', null, 'DENY actor_role cron (twin A: actor_role)');
select throws_ok(pg_temp.ins(1, null, 'pending', pg_temp.u('fil'), 'admin'), '42501', null, 'DENY actor_role admin by a non-admin supervisor (twin A: actor_role)');
-- #2218: the row must match the request's CURRENT status. R2 is already approved (an admin approved it between a filer's write and its audit row), so a
-- filer row to_status pending is refused; the twins below are the same rows on R1, whose current status IS pending
select throws_ok(pg_temp.ins(2, 'flagged', 'pending', pg_temp.u('fil'), 'supervisor'), '42501', null, 'DENY race: filer un-flag row (flagged -> pending) although an admin already approved R2 (twin A: the request''s current status)');
select throws_ok(pg_temp.ins(2, 'pending', 'pending', pg_temp.u('fil'), 'supervisor', 'edited in place'), '42501', null, 'DENY race: filer edited-in-place row although R2 is already approved (twin B: the request''s current status)');
select lives_ok(pg_temp.ins(1, 'flagged', 'pending', pg_temp.u('fil'), 'supervisor'), 'ALLOW twin of the race denies: filer un-flag row (flagged -> pending) on R1, whose current status is pending');
select lives_ok(pg_temp.ins(1, 'pending', 'pending', pg_temp.u('fil'), 'supervisor', 'edited in place'), 'ALLOW twin of the race denies: filer edited-in-place row on R1, whose current status is pending');
select throws_ok(pg_temp.ins(3, null, 'pending', pg_temp.u('fil'), 'supervisor'), '42501', null, 'DENY someone else''s request (twin A: request_id; R3 is pending, so only the filer clause fails)');
-- DENY reserved wording, one column (reason) away from ALLOW B
select throws_ok(pg_temp.ins(1, 'pending', 'pending', pg_temp.u('fil'), 'supervisor', 'materialization blocked: x'), '42501', null, 'DENY filer: reserved reason (twin B: reason)');
select throws_ok(pg_temp.ins(1, 'pending', 'pending', pg_temp.u('fil'), 'supervisor', '  Materialisation deferred: x'), '42501', null, 'DENY filer: reserved reason, leading spaces, British spelling (twin B: reason)');
select lives_ok(pg_temp.ins(1, 'pending', 'pending', pg_temp.u('fil'), 'supervisor', 'materializations noted'), 'ALLOW filer: a reason that only starts with the letters of the word (twin of the denies above)');

-- R2-F1: occurred_at is the column default (now()), never the caller's; twins of ALLOW A that differ in occurred_at only
select lives_ok(pg_temp.ins_at(1, 'now()', pg_temp.u('fil')), 'ALLOW occurred_at = now() (the default; twin of the two denies below: occurred_at)');
select throws_ok(pg_temp.ins_at(1, 'now() - interval ''1 day''', pg_temp.u('fil')), '42501', null, 'DENY back-dated occurred_at (twin: occurred_at = now())');
select throws_ok(pg_temp.ins_at(1, 'now() + interval ''1 day''', pg_temp.u('fil')), '42501', null, 'DENY future-dated occurred_at (twin: occurred_at = now())');

-- to_status IN ('pending','cancelled'): R2 is APPROVED and filed by fil, so the filer clause holds and only the IN list can refuse
reset role;
update public.guard_requests set status = 'cancelled' where id = pg_temp.q(2);
set local role authenticated;
select lives_ok(pg_temp.ins(2, 'approved', 'cancelled', pg_temp.u('fil'), 'supervisor', 'filer cancels'), 'ALLOW twin: R2 cancelled, supervisor row to_status cancelled');
reset role;
update public.guard_requests set status = 'approved' where id = pg_temp.q(2);
set local role authenticated;
select throws_ok(pg_temp.ins(2, 'pending', 'approved', pg_temp.u('fil'), 'supervisor'), '42501', null, 'DENY supervisor row to_status approved although R2 really is approved (twin: to_status cancelled)');
select throws_ok(pg_temp.ins(2, 'pending', 'approved', pg_temp.u('fil'), 'supervisor', 'self approval'), '42501', null, 'DENY the filer cannot write an approval row for their own request');

-- ===== another supervisor (b2) and a store supervisor who can READ the request (b3) ================================================
select pg_temp.as_user(pg_temp.u('oth'));
select lives_ok(pg_temp.ins(3, null, 'pending', pg_temp.u('oth'), 'supervisor'), 'ALLOW twin: oth, own request R3');
select throws_ok(pg_temp.ins(1, null, 'pending', pg_temp.u('oth'), 'supervisor'), '42501', null, 'DENY oth on R1, which fil filed (twin: request_id)');
select pg_temp.as_user(pg_temp.u('rd'));
select is((select count(*)::int from public.guard_requests where id = pg_temp.q(1)), 1, 'rd (store supervisor) can READ R1 through detachment_supervisors');
select lives_ok(pg_temp.ins(4, null, 'pending', pg_temp.u('rd'), 'supervisor'), 'ALLOW twin: rd, own request R4');
select throws_ok(pg_temp.ins(1, null, 'pending', pg_temp.u('rd'), 'supervisor'), '42501', null, 'DENY rd on R1: readable is not filed (twin: request_id)');

-- ===== admin tier (a1) =============================================================================================================
select pg_temp.as_user(pg_temp.u('adm'));
-- every admin transition row, on a request adm did not file
select lives_ok(pg_temp.ins(2, 'pending', 'approved', pg_temp.u('adm'), 'admin'), 'ALLOW admin approve row on a request they did not file');
select lives_ok(pg_temp.ins(2, 'pending', 'flagged', pg_temp.u('adm'), 'admin', 'check the dates'), 'ALLOW admin flag row');
select lives_ok(pg_temp.ins(2, 'flagged', 'pending', pg_temp.u('adm'), 'admin'), 'ALLOW admin un-flag row');
select lives_ok(pg_temp.ins(2, 'approved', 'cancelled', pg_temp.u('adm'), 'admin', 'duplicate'), 'ALLOW admin cancel row');
select lives_ok(pg_temp.ins(2, 'approved', 'pending', pg_temp.u('adm'), 'admin'), 'ALLOW admin un-approve row');
-- DENY, each one column away from ALLOW "admin approve" (R2, adm, admin)
select throws_ok(pg_temp.ins(2, 'pending', 'approved', pg_temp.u('fil'), 'admin'), '42501', null, 'DENY admin row with actor_id = another user (twin: actor_id)');
select throws_ok(pg_temp.ins(2, 'pending', 'approved', null, 'admin'), '42501', null, 'DENY admin row with actor_id NULL (twin: actor_id)');
select throws_ok(pg_temp.ins(2, 'pending', 'approved', pg_temp.u('adm'), 'cron'), '42501', null, 'DENY actor_role cron even for an admin (twin: actor_role)');
select throws_ok(pg_temp.ins(2, 'pending', 'approved', pg_temp.u('adm'), 'supervisor'), '42501', null, 'DENY supervisor row by an admin on a request they did not file (twin: actor_role)');
select throws_ok(pg_temp.ins(2, 'pending', 'approved', pg_temp.u('adm'), 'admin', 'materialization blocked: x'), '42501', null, 'DENY reserved reason by an admin on a request they did not file (twin: reason)');
-- the shared reserved-reason table (admin row, otherwise identical)
select throws_ok(pg_temp.ins(2, 'pending', 'approved', pg_temp.u('adm'), 'admin', 'materialization'), '42501', null, 'DENY reason "materialization" (bare)');
select throws_ok(pg_temp.ins(2, 'pending', 'approved', pg_temp.u('adm'), 'admin', 'MATERIALIZATION:'), '42501', null, 'DENY reason "MATERIALIZATION:" (case-insensitive, punctuation ends the word)');
select throws_ok(pg_temp.ins(2, 'pending', 'approved', pg_temp.u('adm'), 'admin', '  Materialisation deferred'), '42501', null, 'DENY reason "  Materialisation deferred"');
select throws_ok(pg_temp.ins(2, 'pending', 'approved', pg_temp.u('adm'), 'admin', E'\t materialization blocked: tabbed'), '42501', null, 'DENY reason with a leading tab');
select lives_ok(pg_temp.ins(2, 'pending', 'approved', pg_temp.u('adm'), 'admin', 'materializations noted'), 'ALLOW reason "materializations noted" (end-of-word: more letters follow)');
select lives_ok(pg_temp.ins(2, 'pending', 'approved', pg_temp.u('adm'), 'admin', 'materialized early'), 'ALLOW reason "materialized early"');
select lives_ok(pg_temp.ins(2, 'pending', 'approved', pg_temp.u('adm'), 'admin', 'the materialization blocked'), 'ALLOW reason "the materialization blocked" (not at the start)');
select lives_ok(pg_temp.ins(2, 'pending', 'approved', pg_temp.u('adm'), 'admin', 'materialization_x'), 'ALLOW reason "materialization_x" (underscore continues the word)');
select lives_ok(pg_temp.ins(2, 'pending', 'approved', pg_temp.u('adm'), 'admin', ''), 'ALLOW empty reason');
select lives_ok(pg_temp.ins(2, 'pending', 'approved', pg_temp.u('adm'), 'admin', null), 'ALLOW NULL reason');

-- inactive admin: the same row the active admin just wrote, differing only in who
select pg_temp.as_user(pg_temp.u('inactive'));
select throws_ok(pg_temp.ins(2, 'pending', 'approved', pg_temp.u('inactive'), 'admin'), '42501', null, 'DENY an inactive admin (twin: the active admin''s identical row)');

-- an admin-tier user who FILED the request: supervisor row (site A as an admin) and admin row both land
select pg_temp.as_user(pg_temp.u('adf'));
select lives_ok(pg_temp.ins(5, null, 'pending', pg_temp.u('adf'), 'supervisor'), 'ALLOW admin-tier filer: supervisor row on their own request (site A as an admin)');
select lives_ok(pg_temp.ins(5, 'pending', 'flagged', pg_temp.u('adf'), 'admin', 'self-flag'), 'ALLOW admin-tier filer: admin row on their own request');

-- anon holds no grant on the table at all
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok(pg_temp.ins(1, null, 'pending', pg_temp.u('fil'), 'supervisor'), '42501', null, 'DENY anon (no grant)');
reset role;
select set_config('request.jwt.claims', '', true);

-- ===== definer writers still land ==================================================================================================
-- materialize_one_request is SECURITY DEFINER (owner = the table owner, no FORCE RLS): called by a signed-in ADMIN it writes its cron-role,
-- audit row (#2900 PR 4: actor_role DERIVED = admin for a signed-in non-filer, actor_id = auth.uid(); before, the caller's 'cron' was written as sent) although
-- no authenticated session could insert that row itself under the policy.
select pg_temp.mk(11, 'approved', 'fil');
select is(pg_temp.audit_rows(11), 0, 'definer: no audit row yet for the due request');
set local role authenticated;
select pg_temp.as_user(pg_temp.u('edt'));
select lives_ok(format('select public.materialize_one_request(%L)', pg_temp.q(11)), 'definer: materialize_one_request runs for a signed-in Deployment editor');
reset role;
select set_config('request.jwt.claims', '', true);
select is((select count(*)::int from public.guard_request_audit where request_id = pg_temp.q(11) and actor_role = 'admin' and actor_id = pg_temp.u('edt')), 1,
          'definer: ... and its derived actor_role admin audit row landed, never the cron label (the policy does not touch the table owner)');
select pg_temp.mk(12, 'approved', 'fil', -1);
set local role service_role;
select lives_ok($$ create temp table cron_run as select * from public.cron_materialize_due_requests(true) $$, 'definer: cron_materialize_due_requests runs');
reset role;
select ok((select count(*)::int from public.guard_request_audit where request_id = pg_temp.q(12) and actor_role = 'cron') >= 1, 'definer: ... and its audit row for the due request landed');

-- ===== the restore RPC under real roles (#2900 PR 4) ===============================================================================
-- gm_revert_request_bound is SECURITY DEFINER and DERIVES the audit row (actor_id = auth.uid(), actor_role = admin, or supervisor for the request's own filer),
-- so the INSERT policy no longer judges a caller-built row. What replaces the old "forged p_audit is refused by RLS" proofs: a forged actor_id / actor_role key is 22023
-- (the audit allowlist is `reason` only), a missing actor cannot happen (derived), the reserved reason is 42501, and each refusal rolls EVERYTHING back. Each refused call
-- is followed by the proper call on the same request: the twin differs only in p_audit.
create function pg_temp.upd_cancel() returns jsonb language sql as $f$ select jsonb_build_object('status', 'cancelled', 'cancelled_at', now()) $f$;
create function pg_temp.upd_undo() returns jsonb language sql as $f$ select jsonb_build_object('status', 'pending', 'approved_at', null, 'approved_by', null) $f$;
create function pg_temp.rpc(n int, p_from text, p_upd jsonb, p_audit jsonb) returns text language sql as $f$
  select format('select public.gm_revert_request_bound(%L, %L, %L::jsonb, %L::jsonb, false, null, (select r.materialized_movement_id from public.guard_requests r where r.id = %L), (select case when r2.request_type = ''transfer'' then r2.detachment_id end from public.guard_requests r2 where r2.id = %L))', pg_temp.q(n), p_from, p_upd,
                p_audit, pg_temp.q(n), pg_temp.q(n)) $f$;
-- 'guard status | request status | linked movement? | movements | audit rows'
create function pg_temp.st(n int) returns text language sql as $f$
  select e.status || '|' || r.status || '|' || (r.materialized_movement_id is not null)::text
         || '|' || (select count(*) from public.guard_movement_reports m where m.guard_id = e.id)::text
         || '|' || (select count(*) from public.guard_request_audit a where a.request_id = r.id)::text
    from public.employees e join public.guard_requests r on r.subject_guard_id = e.id where e.id = pg_temp.g(n) and r.id = pg_temp.q(n) $f$;

-- 21 admin cancel (forged variants first), 22 admin un-approve, 23 admin-tier filer cancelling their own request, 24-27 forged audits
select pg_temp.mk(21, 'approved', 'fil'); select pg_temp.mk(22, 'approved', 'fil'); select pg_temp.mk(23, 'approved', 'adf');
select pg_temp.mk(24, 'approved', 'fil'); select pg_temp.mk(25, 'approved', 'fil'); select pg_temp.mk(26, 'approved', 'fil'); select pg_temp.mk(27, 'approved', 'fil');
select public.materialize_one_request(pg_temp.q(n)) from generate_series(21, 27) n;
select is(pg_temp.st(21), 'on_vacation_leave|approved|true|1|1', 'restore fixture: the request materialized (guard on leave, movement linked, one audit row)');

set local role authenticated;
select pg_temp.as_user(pg_temp.u('adm'));
-- forged p_audit variants: refused and NOTHING changed (twin: the proper reason-only audit below)
select throws_ok(pg_temp.rpc(24, 'approved', pg_temp.upd_cancel(), jsonb_build_object('actor_id', pg_temp.u('fil'), 'reason', 'x')), '22023', null, 'restore DENY: p_audit carries an actor_id (forged actor; twin: no actor key)');
select is(pg_temp.st(24), 'on_vacation_leave|approved|true|1|1', 'restore DENY rolled EVERYTHING back (guard still on leave, request approved, movement linked and present, no audit row)');
select lives_ok(pg_temp.rpc(24, 'approved', pg_temp.upd_cancel(), jsonb_build_object('reason', 'x')), 'restore ALLOW twin: the same call with the reason only');
select throws_ok(pg_temp.rpc(25, 'approved', pg_temp.upd_cancel(), jsonb_build_object('actor_role', 'cron', 'reason', 'x')), '22023', null, 'restore DENY: p_audit carries actor_role cron (twin: no role key)');
select is(pg_temp.st(25), 'on_vacation_leave|approved|true|1|1', 'restore DENY (cron role) rolled everything back');
select lives_ok(pg_temp.rpc(25, 'approved', pg_temp.upd_cancel(), jsonb_build_object('reason', 'x')), 'restore ALLOW twin: the same call with the reason only');
select throws_ok(pg_temp.rpc(26, 'approved', pg_temp.upd_cancel(), jsonb_build_object('reason', 'materialization blocked: x')), '42501', null, 'restore DENY: p_audit reserved reason (twin: reason)');
select is(pg_temp.st(26), 'on_vacation_leave|approved|true|1|1', 'restore DENY (reserved reason) rolled everything back');
select lives_ok(pg_temp.rpc(26, 'approved', pg_temp.upd_cancel(), jsonb_build_object('reason', 'x')), 'restore ALLOW twin: the same call with an ordinary reason');
-- a missing actor cannot happen any more (derived): an explicit NULL actor_id key is still a forged key
select throws_ok(pg_temp.rpc(27, 'approved', pg_temp.upd_cancel(), '{"actor_id":null,"reason":"x"}'), '22023', null, 'restore DENY: p_audit actor_id key (even NULL) is refused: the actor is derived, never sent');
select is(pg_temp.st(27), 'on_vacation_leave|approved|true|1|1', 'restore DENY (actor key) rolled everything back');
select lives_ok(pg_temp.rpc(27, 'approved', pg_temp.upd_cancel(), jsonb_build_object('reason', 'x')), 'restore ALLOW twin: the same call with the reason only (the actor is derived)');
select is(pg_temp.st(24), 'on_duty|cancelled|false|0|2', 'restore ALLOW: admin cancel of a materialized request restored the guard, deleted the movement, wrote the admin audit row');
select is((select actor_role || ':' || actor_id::text from public.guard_request_audit where request_id = pg_temp.q(24) and to_status = 'cancelled'), 'admin:' || pg_temp.u('adm')::text, 'restore ALLOW: that audit row is actor_role admin with the caller as actor (derived)');
-- un-approve (admin)
select lives_ok(pg_temp.rpc(22, 'approved', pg_temp.upd_undo(), jsonb_build_object('reason', null)), 'restore ALLOW: admin un-approve of a materialized request');
select is(pg_temp.st(22), 'on_duty|pending|false|0|2', 'restore ALLOW: un-approve restored the guard, removed the movement, wrote its audit row');
-- an admin-tier FILER cancelling their own materialized request: the role is admin (owner decision 2026-12-13: an admin's cancel is always admin)
select pg_temp.as_user(pg_temp.u('adf'));
select lives_ok(pg_temp.rpc(23, 'approved', pg_temp.upd_cancel(), jsonb_build_object('reason', 'own request')), 'restore ALLOW: admin-tier filer cancels their own request (admin row)');
select is(pg_temp.st(23), 'on_duty|cancelled|false|0|2', 'restore ALLOW: ... the whole restore committed');
select is((select actor_role from public.guard_request_audit where request_id = pg_temp.q(23) and to_status = 'cancelled'), 'admin', 'restore ALLOW: ... and its audit row is actor_role admin');
reset role;
select set_config('request.jwt.claims', '', true);

select * from finish();
rollback;
