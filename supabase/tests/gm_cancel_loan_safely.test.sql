-- Proof for the safe cancel of the NEWER loan in a two-loan chain (PR 4b, Task 12 / Codex addendum F1; function in migration B:
-- 20261118120100_gm_return_borrowed.sql), executed as the REAL session roles (`set local role` + request.jwt.claims) on the replayed schema.
--
-- Under test: public.gm_cancel_loan_safely(p jsonb) RETURNS jsonb, SECURITY DEFINER since #2900 PR 2 (20270125100100), EXECUTE for authenticated only. The previous deploy
-- still sends the plan that buildCommitPlan (lib/movements/status-transitions.ts) builds for a loan cancel: {id, from, update, employee{id, status, detachment_id,
-- expected_status, expected_detachment_id[, unassign_if_store_closed]}, linked, audit{from_status, to_status, actor_id, actor_role, reason}}; only the loan id is read from it.
-- In ONE transaction it locks the guard's employee row, then the guard's open loans (ORDER BY id), re-evaluates the safe-cancel rule on
-- exactly those locked rows, REBUILDS update / audit / employee from those rows and auth.uid() (forged keys are ignored), and calls gm_commit_transition with that plan.
-- Naming here: NEWER = the loan being cancelled (filed while the guard was borrowed: prior_status 'borrowed', prior store = the older
-- loan's destination); OLDER = the other open loan. The plan's rule (a)-(e) with X = NEWER and Y = OLDER:
--   (a) exactly two open loans (review_status borrowed, returned_at null)      (b) NEWER applied, prior_status 'borrowed'
--   (c) the guard shows NEWER's state: borrowed at COALESCE(borrowed_to, prior)  (d) OLDER ends where NEWER began
--   (e) OLDER is restorable once alone: prior_status not null and not 'borrowed'
-- Replies: gm_commit_transition's own (committed / conflict / store_closed ...) unchanged, or {"status":"not_safe"} with nothing written.
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); loans are filed through the REAL gm_file_movement; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(74);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('a7a7a7a7-0000-4000-8000-0000000000a1', 'pgtap-gcl-admin@pgtap.invalid',    'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000a2', 'pgtap-gcl-inactive@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000b1', 'pgtap-gcl-guard@pgtap.invalid',    'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000c1', 'pgtap-gcl-sup@pgtap.invalid',      'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000a3', 'pgtap-gcl-readonly@pgtap.invalid',  'authenticated', 'authenticated'),
  ('a7a7a7a7-0000-4000-8000-0000000000c2', 'pgtap-gcl-supclass@pgtap.invalid',  'authenticated', 'authenticated');
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('accounting', 'deployment', 'write') on conflict do nothing;
update public.profiles set roles = array['admin'], admin_classifications = array['accounting'], status = 'active' where id = 'a7a7a7a7-0000-4000-8000-0000000000a3';
update public.profiles set roles = array['supervisor'], admin_classifications = array['deployment'], status = 'active' where id = 'a7a7a7a7-0000-4000-8000-0000000000c2';
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active'   where id = 'a7a7a7a7-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['admin'],      status = 'inactive' where id = 'a7a7a7a7-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['guard'],      status = 'active'   where id = 'a7a7a7a7-0000-4000-8000-0000000000b1';
update public.profiles set roles = array['supervisor'], status = 'active'   where id = 'a7a7a7a7-0000-4000-8000-0000000000c1';

insert into public.clients (id, name) values ('c7c7c7c7-0000-4000-8000-000000000001', 'pgTAP GCL Client');
-- H = the guard's home, A = the older loan's destination, B = the newer loan's destination, Z = a store the guard is never lent to
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d7d7d7d7-0000-4000-8000-000000000001', 'pgTAP GCL Home', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01'),
  ('d7d7d7d7-0000-4000-8000-000000000002', 'pgTAP GCL A',    'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01'),
  ('d7d7d7d7-0000-4000-8000-000000000003', 'pgTAP GCL B',    'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01'),
  ('d7d7d7d7-0000-4000-8000-000000000004', 'pgTAP GCL Z',    'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01');
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date)
values ('d7d7d7d7-0000-4000-8000-000000000005', 'pgTAP GCL Closed', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001',
        '2025-01-01', 'terminated', '2026-10-31');

create function pg_temp.g(n int) returns uuid language sql immutable as $f$ select ('e7e7e7e7-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.d(label text) returns uuid language sql immutable as $f$
  select case label when 'H' then 'd7d7d7d7-0000-4000-8000-000000000001'::uuid when 'A' then 'd7d7d7d7-0000-4000-8000-000000000002'::uuid
                    when 'B' then 'd7d7d7d7-0000-4000-8000-000000000003'::uuid when 'Z' then 'd7d7d7d7-0000-4000-8000-000000000004'::uuid
                    when 'C' then 'd7d7d7d7-0000-4000-8000-000000000005'::uuid end
$f$;
create function pg_temp.as_user(p_sub text) returns void language sql as $f$
  select set_config('request.jwt.claims', '{"sub":"' || p_sub || '","role":"authenticated"}', true)
$f$;
create function pg_temp.as_admin() returns void language sql as $f$ select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a1') $f$;
create temp table t_r(k text primary key, reply jsonb);
grant all on t_r to authenticated, service_role, anon;
create temp table t_pre(k text primary key, w jsonb);
grant all on t_pre to authenticated;

-- ids of the two loans of chain n (older = Home -> A, newer = A -> B), and a third (Z) when filed
create function pg_temp.older(n int) returns uuid language sql as $f$ select (reply->>'id')::uuid from t_r where k = 'o' || n $f$;
create function pg_temp.newer(n int) returns uuid language sql as $f$ select (reply->>'id')::uuid from t_r where k = 'n' || n $f$;
create function pg_temp.third(n int) returns uuid language sql as $f$ select (reply->>'id')::uuid from t_r where k = 't' || n $f$;
-- the world of chain n: the employee row and all its loans, byte for byte
create function pg_temp.world(n int) returns jsonb language sql as $f$
  select jsonb_build_object('emp', (select to_jsonb(e) from public.employees e where e.id = pg_temp.g(n)),
                            'loans', coalesce((select jsonb_agg(to_jsonb(m) order by m.id) from public.guard_movement_reports m where m.guard_id = pg_temp.g(n)), '[]'::jsonb),
                            'audit', (select count(*) from public.guard_movement_transition_audit a where a.movement_id in (select id from public.guard_movement_reports where guard_id = pg_temp.g(n))))
$f$;
-- files the chain of guard n through the REAL gm_file_movement (run as an authenticated admin): older Home -> A (guard on_duty at Home),
-- then newer A -> B (guard borrowed at A, so the newer loan's snapshot is prior_status 'borrowed', prior store A)
create function pg_temp.fx(n int, p_third boolean default false) returns void language plpgsql as $f$
declare ro jsonb; rn jsonb; rt jsonb;
begin
  ro := public.gm_file_movement(jsonb_build_object('row', jsonb_build_object('guard_id', pg_temp.g(n), 'movement_type', 'on_duty_borrowed',
          'detachment_id', pg_temp.d('H'), 'effective_date', '2026-10-20', 'borrowed_to_detachment_id', pg_temp.d('A'), 'expected_return', '2099-01-01'),
          'expected_status', 'on_duty'));
  rn := public.gm_file_movement(jsonb_build_object('row', jsonb_build_object('guard_id', pg_temp.g(n), 'movement_type', 'on_duty_borrowed',
          'detachment_id', pg_temp.d('H'), 'effective_date', '2026-10-21', 'borrowed_to_detachment_id', pg_temp.d('B'), 'expected_return', '2099-01-01'),
          'expected_status', 'borrowed'));
  insert into t_r values ('o' || n, ro), ('n' || n, rn);
  if p_third then
    rt := public.gm_file_movement(jsonb_build_object('row', jsonb_build_object('guard_id', pg_temp.g(n), 'movement_type', 'on_duty_borrowed',
            'detachment_id', pg_temp.d('H'), 'effective_date', '2026-10-22', 'borrowed_to_detachment_id', pg_temp.d('Z'), 'expected_return', '2099-01-01'),
            'expected_status', 'borrowed'));
    insert into t_r values ('t' || n, rt);
  end if;
end $f$;
-- the plan buildCommitPlan builds for cancelling loan p_loan of guard p_guard: the employee patch is the loan's snapshot
create function pg_temp.plan(p_loan uuid, p_guard uuid, p_patch_det uuid, p_exp_det uuid) returns jsonb language sql as $f$
  select jsonb_build_object('id', p_loan, 'from', 'borrowed',
    'update', jsonb_build_object('review_status', 'cancelled', 'cancelled_at', '2026-11-12T00:00:00Z', 'cancelled_by', 'a7a7a7a7-0000-4000-8000-0000000000a1', 'cancel_reason', 'pgtap'),
    'employee', jsonb_build_object('id', p_guard, 'status', 'borrowed', 'detachment_id', p_patch_det, 'expected_status', 'borrowed', 'expected_detachment_id', p_exp_det),
    'linked', null,
    'audit', jsonb_build_object('from_status', 'borrowed', 'to_status', 'cancelled', 'actor_id', 'a7a7a7a7-0000-4000-8000-0000000000a1', 'actor_role', 'admin', 'reason', 'pgtap'))
$f$;
-- the standard plan: cancel the NEWER loan of chain n (guard returns to A, expects to be at B)
create function pg_temp.sp(n int) returns jsonb language sql as $f$ select pg_temp.plan(pg_temp.newer(n), pg_temp.g(n), pg_temp.d('A'), pg_temp.d('B')) $f$;
-- the RPC wrapped so a raise shows as a value
create function pg_temp.cs(p jsonb) returns jsonb language plpgsql as $f$
begin
  return public.gm_cancel_loan_safely(p);
exception when others then
  return jsonb_build_object('sqlstate', sqlstate, 'msg', sqlerrm);
end $f$;
create function pg_temp.ret(p_id uuid) returns jsonb language plpgsql as $f$
begin
  return public.gm_return_borrowed(p_id);
exception when others then
  return jsonb_build_object('sqlstate', sqlstate, 'msg', sqlerrm);
end $f$;
-- 'status|store|older returned?|newer review_status'
create function pg_temp.st(n int) returns text language sql as $f$
  select e.status || '|' || coalesce(case e.detachment_id when pg_temp.d('H') then 'H' when pg_temp.d('A') then 'A' when pg_temp.d('B') then 'B'
                                                          when pg_temp.d('Z') then 'Z' when pg_temp.d('C') then 'C' end, '-')
         || '|' || (o.returned_at is not null)::text || '|' || nw.review_status
    from public.employees e, public.guard_movement_reports o, public.guard_movement_reports nw
   where e.id = pg_temp.g(n) and o.id = pg_temp.older(n) and nw.id = pg_temp.newer(n)
$f$;

insert into public.employees (id, employee_type, status, detachment_id)
  select pg_temp.g(n), 'guard', 'on_duty', pg_temp.d('H') from generate_series(1, 20) n;

-- ===== 1. shape and grants =================================================================================================
select has_function('public', 'gm_cancel_loan_safely', array['jsonb'], 'the RPC exists');
select is((select count(*)::int from pg_proc where proname = 'gm_cancel_loan_safely' and pronamespace = 'public'::regnamespace), 1, 'exactly one overload exists');
select is((select prosecdef from pg_proc where oid = 'public.gm_cancel_loan_safely(jsonb)'::regprocedure), true, 'it is SECURITY DEFINER (the Deployment gate decides, #2900 PR 2)');
select is((select provolatile from pg_proc where oid = 'public.gm_cancel_loan_safely(jsonb)'::regprocedure), 'v', 'it is VOLATILE');
select ok((select 'search_path=public, pg_temp' = any (p.proconfig) and 'lock_timeout=5s' = any (p.proconfig) from pg_proc p where p.oid = 'public.gm_cancel_loan_safely(jsonb)'::regprocedure),
          'proconfig pins search_path = public, pg_temp and lock_timeout = 5s (h33)');
select is(has_function_privilege('anon', 'public.gm_cancel_loan_safely(jsonb)', 'EXECUTE'), false, 'anon cannot execute');
select is(has_function_privilege('authenticated', 'public.gm_cancel_loan_safely(jsonb)', 'EXECUTE'), true, 'authenticated can execute');
select is(has_function_privilege('service_role', 'public.gm_cancel_loan_safely(jsonb)', 'EXECUTE'), false, 'service_role cannot execute (revoked explicitly)');
select is((select count(*)::int from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
            where p.oid = 'public.gm_cancel_loan_safely(jsonb)'::regprocedure and a.grantee = 0), 0, 'PUBLIC has no EXECUTE');
select is((select array_agg(distinct pg_get_userbyid(a.grantee)::text order by pg_get_userbyid(a.grantee)::text)
             from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.gm_cancel_loan_safely(jsonb)'::regprocedure),
          array['authenticated', 'postgres'], 'the ACL is exactly the owner and authenticated');

-- ===== 2. fixtures: the chains, filed through the real gm_file_movement =====================================================
set local role authenticated;
select pg_temp.as_admin();
select pg_temp.fx(n) from generate_series(1, 20) n where n <> 3;
select pg_temp.fx(3, true);
reset role;

-- mutations that turn a valid chain into each rule arm (privileged)
update public.guard_movement_reports set returned_at = '2026-11-02T00:00:00Z' where id = pg_temp.older(14);                    -- one open loan only
update public.guard_movement_reports set review_status = 'cancelled', cancelled_at = now() where id = pg_temp.newer(15);          -- the newer loan is not open
update public.guard_movement_reports set prior_status = 'borrowed' where id = pg_temp.older(4);                                   -- (e) older not restorable once alone
update public.employees set status = 'on_vacation_leave' where id = pg_temp.g(5);                                                 -- (c) guard on leave
update public.employees set detachment_id = pg_temp.d('Z') where id = pg_temp.g(6);                                               -- (c) guard moved by an order
update public.guard_movement_reports set prior_status = 'on_duty' where id = pg_temp.newer(8);                                    -- (b) newer was not filed while borrowed
update public.guard_movement_reports set applied_to_status = false where id = pg_temp.newer(9);                                   -- (b) newer not applied
update public.guard_movement_reports set borrowed_to_detachment_id = pg_temp.d('Z') where id = pg_temp.older(10);                  -- (d) older ends elsewhere than newer began
-- the closed-store passthrough: the older loan ends at a (now) closed store C, which is where the newer one began
update public.guard_movement_reports set borrowed_to_detachment_id = pg_temp.d('C') where id = pg_temp.older(11);
update public.guard_movement_reports set prior_detachment_id = pg_temp.d('C') where id = pg_temp.newer(11);
-- the F1 schedule: the REAL nightly job runs after the page was read; only the older loan is due
update public.guard_movement_reports set expected_return = '2020-01-01' where id = pg_temp.older(2);
select public.cron_return_due_borrowed();
insert into t_pre select 'w' || n, pg_temp.world(n) from generate_series(1, 20) n;

-- ===== 3. deny (42501), nothing written ====================================================================================
set local role authenticated;
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000c1');
insert into t_r values ('d_sup', pg_temp.cs(pg_temp.sp(12)));
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000b1');
insert into t_r values ('d_guard', pg_temp.cs(pg_temp.sp(12)));
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a2');
insert into t_r values ('d_inactive', pg_temp.cs(pg_temp.sp(12)));
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000a3');
insert into t_r values ('d_readonly', pg_temp.cs(pg_temp.sp(12)));
select pg_temp.as_user('a7a7a7a7-0000-4000-8000-0000000000c2');
insert into t_r values ('d_supclass', pg_temp.cs(pg_temp.sp(12)));
select set_config('request.jwt.claims', '{"role":"authenticated"}', true);
insert into t_r values ('d_nouser', pg_temp.cs(pg_temp.sp(12)));
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into t_r values ('d_service', pg_temp.cs(pg_temp.sp(12)));
reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
insert into t_r values ('d_anon', pg_temp.cs(pg_temp.sp(12)));
reset role;
select is((select reply->>'sqlstate' || ' ' || (reply->>'msg') from t_r where k = 'd_sup'), '42501 Admin access required', 'a supervisor is refused by the gate');
select is((select reply->>'sqlstate' || ' ' || (reply->>'msg') from t_r where k = 'd_guard'), '42501 Admin access required', 'a guard-role user is refused');
select is((select reply->>'sqlstate' || ' ' || (reply->>'msg') from t_r where k = 'd_inactive'), '42501 Not signed in or the account is not active', 'an inactive admin is refused');
select is((select reply->>'sqlstate' || ' ' || (reply->>'msg') from t_r where k = 'd_nouser'), '42501 Not signed in or the account is not active', 'authenticated with no user is refused');
-- catches: a gate that checks only the admin tier (G1: a read-only-Deployment admin cancelled loans) or only the classification (an active supervisor with a leftover one)
select is((select reply->>'sqlstate' || ' ' || (reply->>'msg') from t_r where k = 'd_readonly'), '42501 Deployment edit access required', 'a read-only-Deployment admin is refused (today they could cancel a loan)');
select is((select reply->>'sqlstate' || ' ' || (reply->>'msg') from t_r where k = 'd_supclass'), '42501 Admin access required', 'an ACTIVE supervisor with an unrestricted Deployment classification is refused (the admin tier is inside the gate)');
select is((select reply->>'sqlstate' from t_r where k = 'd_service'), '42501', 'service_role is refused (no EXECUTE)');
select is((select reply->>'sqlstate' from t_r where k = 'd_anon'), '42501', 'anon is refused (no EXECUTE)');
select is(pg_temp.world(12), (select w from t_pre where k = 'w12'), 'after every refusal: the guard, both loans and the audit rows are byte for byte unchanged');

-- ===== 4. each rule arm refuses with nothing written ======================================================================
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values
  ('r_three_tail',   pg_temp.cs(pg_temp.plan(pg_temp.third(3), pg_temp.g(3), pg_temp.d('B'), pg_temp.d('Z')))),
  ('r_three_mid',    pg_temp.cs(pg_temp.sp(3))),
  ('r_e',            pg_temp.cs(pg_temp.sp(4))),
  ('r_leave',        pg_temp.cs(pg_temp.sp(5))),
  ('r_ao',           pg_temp.cs(pg_temp.sp(6))),
  ('r_b_prior',      pg_temp.cs(pg_temp.sp(8))),
  ('r_b_applied',    pg_temp.cs(pg_temp.sp(9))),
  ('r_d',            pg_temp.cs(pg_temp.sp(10))),
  ('r_one_open',     pg_temp.cs(pg_temp.sp(14))),
  ('r_not_open',     pg_temp.cs(pg_temp.sp(15))),
  ('r_unknown',      pg_temp.cs(pg_temp.plan('f7f7f7f7-0000-4000-8000-ffffffffffff', pg_temp.g(16), pg_temp.d('A'), pg_temp.d('B')))),
  ('r_stale',        pg_temp.cs(pg_temp.sp(2)));
reset role;
select is((select reply from t_r where k = 'r_three_tail'), '{"status":"not_safe"}'::jsonb, 'three open loans (cancelling the tail): not_safe');
select is((select reply from t_r where k = 'r_three_mid'),  '{"status":"not_safe"}'::jsonb, 'three open loans (cancelling the middle one): not_safe');
select is((select reply from t_r where k = 'r_e'),          '{"status":"not_safe"}'::jsonb, '(e) the older loan has prior_status borrowed (would not be restorable once alone): not_safe');
select is((select reply from t_r where k = 'r_leave'),      '{"status":"not_safe"}'::jsonb, '(c) the guard is on leave: not_safe');
select is((select reply from t_r where k = 'r_ao'),         '{"status":"not_safe"}'::jsonb, '(c) the guard was moved by an order (borrowed at another store): not_safe');
select is((select reply from t_r where k = 'r_b_prior'),    '{"status":"not_safe"}'::jsonb, '(b) the cancelled loan has prior_status on_duty: not_safe');
select is((select reply from t_r where k = 'r_b_applied'),  '{"status":"not_safe"}'::jsonb, '(b) the cancelled loan was never applied: not_safe');
select is((select reply from t_r where k = 'r_d'),          '{"status":"not_safe"}'::jsonb, '(d) the older loan ends somewhere else than the newer one began: not_safe');
select is((select reply from t_r where k = 'r_one_open'),   '{"status":"not_safe"}'::jsonb, '(a) only one open loan: not_safe');
select is((select reply from t_r where k = 'r_not_open'),   '{"status":"not_safe"}'::jsonb, 'the loan to cancel is not open: not_safe');
select is((select reply from t_r where k = 'r_unknown'),    '{"status":"not_safe"}'::jsonb, 'an unknown loan id: not_safe');
select is(pg_temp.world(3) , (select w from t_pre where k = 'w3'),  'three loans: nothing written');
select is(pg_temp.world(4) , (select w from t_pre where k = 'w4'),  '(e): nothing written');
select is(pg_temp.world(5) , (select w from t_pre where k = 'w5'),  'on leave: nothing written');
select is(pg_temp.world(6) , (select w from t_pre where k = 'w6'),  'moved by an order: nothing written');
select is(pg_temp.world(8) , (select w from t_pre where k = 'w8'),  '(b) prior_status: nothing written');
select is(pg_temp.world(9) , (select w from t_pre where k = 'w9'),  '(b) not applied: nothing written');
select is(pg_temp.world(10), (select w from t_pre where k = 'w10'), '(d): nothing written');
select is(pg_temp.world(14), (select w from t_pre where k = 'w14'), 'one open loan: nothing written');
select is(pg_temp.world(15), (select w from t_pre where k = 'w15'), 'loan not open: nothing written');

-- ===== 5. the stale schedule (F1): the REAL nightly job ran first ==========================================================
-- Both the current cron body (restores the guard to the older loan's home and stamps it) and the PR 4b replacement (stamps the due,
-- older loan and leaves the guard) leave the SAME verdict: the older loan is closed, so the pair is no longer a two-open-loan chain.
select ok((select returned_at is not null from public.guard_movement_reports where id = pg_temp.older(2)), 'F1: the real cron_return_due_borrowed() closed the older (due) loan');
select ok((select returned_at is null and review_status = 'borrowed' from public.guard_movement_reports where id = pg_temp.newer(2)), 'F1: the newer loan is still open');
select is((select reply from t_r where k = 'r_stale'), '{"status":"not_safe"}'::jsonb, 'F1: the cancel of the newer loan after the cron answers not_safe (a stale page cannot cancel into a loan-less placement)');
select is(pg_temp.world(2), (select w from t_pre where k = 'w2'), 'F1: the cancel call itself changed nothing (employee, loans and audit rows before = after the call)');

-- ===== 6. happy path, end to end ===========================================================================================
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('h_cancel', pg_temp.cs(pg_temp.sp(1)));
reset role;
select is((select reply from t_r where k = 'h_cancel'), '{"status":"committed","linked":null}'::jsonb, 'cancelling the newer loan returns gm_commit_transition''s committed reply unchanged');
select is(pg_temp.st(1), 'borrowed|A|false|cancelled', 'the guard is borrowed at A (the older loan''s destination), the newer loan is cancelled, the older one is still open');
select is((select count(*)::int from public.guard_movement_transition_audit where movement_id = pg_temp.newer(1) and to_status = 'cancelled'), 1, 'the cancel wrote its transition-audit row');
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('h_return', pg_temp.ret(pg_temp.older(1)));
reset role;
select is((select reply from t_r where k = 'h_return'), jsonb_build_object('status', 'returned', 'guard_id', pg_temp.g(1), 'restored_detachment_id', pg_temp.d('H')),
          'then Return now on the older loan restores the guard to Home (the promise of the confirm text)');
select is(pg_temp.st(1), 'on_duty|H|true|cancelled', 'end to end: the guard is on duty at Home, the older loan returned, the newer one cancelled');

-- ===== 7. plan shape (22023) and FORGED keys (ignored, never trusted) ======================================================
-- The loan id is the only thing read from the plan. A payload that is not an object or names no loan is refused; every other key is IGNORED (the previous deploy keeps
-- working, and a forged one writes nothing the function did not derive from the locked rows and auth.uid()).
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values
  ('v_array',      pg_temp.cs('[]'::jsonb)),
  ('v_null',       pg_temp.cs(null)),
  ('v_no_id',      pg_temp.cs(pg_temp.sp(7) - 'id')),
  ('v_id_number',  pg_temp.cs(jsonb_set(pg_temp.sp(7), '{id}', '7'::jsonb)));
reset role;
select is((select array_agg(reply->>'sqlstate' order by k) from t_r where k like 'v\_%'), array_fill('22023'::text, array[(select count(*)::int from t_r where k like 'v\_%')]),
          'a non-object payload, or one that names no loan, is refused 22023');
select is((select count(*)::int from t_r where k like 'v\_%'), 4, 'four refusal variants ran');
select is(pg_temp.world(7), (select w from t_pre where k = 'w7'), 'refused plans: nothing written');
-- R1-B7 (catches the page's read being ignored: the guard's posting and the loan's destination both corrected B -> C after the page read B still passes rule (c), so the cancel would run on a state the user never saw)
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('x_stale_det', pg_temp.cs(jsonb_set(pg_temp.sp(7), '{employee,expected_detachment_id}', to_jsonb(pg_temp.d('Z')::text)))),
                       ('x_stale_status', pg_temp.cs(jsonb_set(pg_temp.sp(7), '{employee,expected_status}', '"on_duty"'::jsonb)));
reset role;
select is((select array_agg(reply order by k) from t_r where k like 'x\_stale%'), array['{"status":"not_safe"}'::jsonb, '{"status":"not_safe"}'::jsonb], 'a stale expected_detachment_id or expected_status is not_safe');
-- R2-B4 (catches a plan naming only one of the two expected guard-state keys, or none, running the cancel on a state the page never named; the previous body refused each)
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('m_no_det', pg_temp.cs(pg_temp.sp(7) #- '{employee,expected_detachment_id}')), ('m_no_status', pg_temp.cs(pg_temp.sp(7) #- '{employee,expected_status}')), ('m_no_employee', pg_temp.cs(pg_temp.sp(7) - 'employee'));
reset role;
select is((select array_agg(reply->>'sqlstate' || '|' || (reply->>'msg') order by k) from t_r where k like 'm\_%'), array_fill('22023|gm_cancel_loan_safely: the plan must carry the loan''s expected guard state'::text, array[3]), 'a plan missing expected_detachment_id, expected_status or the employee object is refused 22023');
select is(pg_temp.world(7), (select w from t_pre where k = 'w7'), 'stale expectations: nothing written (the honest-expectation cancel of the same chain follows in the forged-keys case)');
-- catches: a DEFINER body that still forwards the caller's JSON (the core takes actor_id / actor_role / reason / the update columns / the employee patch from it)
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('f_forged', pg_temp.cs(pg_temp.sp(7) || jsonb_build_object(
  'from', 'deployed',
  'update', jsonb_build_object('review_status', 'withdrawn', 'cancelled_by', 'f0f0f0f0-0000-4000-8000-000000000001', 'cancel_reason', 'FORGED', 'reviewer_notes', 'FORGED', 'applied_to_status', false),
  'employee', jsonb_build_object('id', pg_temp.g(17), 'status', 'on_duty', 'detachment_id', pg_temp.d('Z'), 'expected_status', 'borrowed', 'expected_detachment_id', pg_temp.d('B')),
  'linked', jsonb_build_object('id', pg_temp.older(7), 'update', jsonb_build_object('review_status', 'cancelled'), 'audit', jsonb_build_object('from_status', 'borrowed', 'to_status', 'cancelled')),
  'audit', jsonb_build_object('from_status', 'borrowed', 'to_status', 'approved', 'actor_id', 'f0f0f0f0-0000-4000-8000-000000000001', 'actor_role', 'cron', 'reason', 'FORGED'))));
reset role;
select is((select reply from t_r where k = 'f_forged'), '{"status":"committed","linked":null}'::jsonb, 'a plan with every forged key still cancels the loan (the previous deploy''s payloads keep working) and no linked walk-back ran');
select is((select review_status || '|' || cancelled_by::text from public.guard_movement_reports where id = pg_temp.newer(7)), 'cancelled|a7a7a7a7-0000-4000-8000-0000000000a1',
          'forged update: review_status is cancelled (not withdrawn) and cancelled_by is auth.uid() (not the forged account)');
select is((select cancel_reason from public.guard_movement_reports where id = pg_temp.newer(7)), 'Cancelled: the newer of two open loans (safe cancel)', 'forged update: cancel_reason is the derived text');
select is((select reviewer_notes from public.guard_movement_reports where id = pg_temp.newer(7)), null, 'forged update: an extra column (reviewer_notes) was not written');
select is((select actor_id::text from public.guard_movement_transition_audit where movement_id = pg_temp.newer(7) and to_status = 'cancelled'), 'a7a7a7a7-0000-4000-8000-0000000000a1', 'forged audit: actor_id is auth.uid()');
select is((select actor_role || '|' || reason from public.guard_movement_transition_audit where movement_id = pg_temp.newer(7) and to_status = 'cancelled'),
          'admin|Cancelled: the newer of two open loans (safe cancel)', 'forged audit: actor_role and reason are the derived values (to_status cancelled, not approved)');
select is(pg_temp.st(7), 'borrowed|A|false|cancelled', 'forged employee patch: the guard is borrowed at A (the loan''s own snapshot), not on_duty at Z');
select is(pg_temp.world(17), (select w from t_pre where k = 'w17'), 'forged employee id: the other guard is untouched');
select is((select review_status || '|' || (returned_at is null)::text from public.guard_movement_reports where id = pg_temp.older(7)), 'borrowed|true', 'forged linked: the older loan was not touched');

-- ===== 8. gm_commit_transition's own replies pass through unchanged ========================================================
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('p_closed', pg_temp.cs(pg_temp.plan(pg_temp.newer(11), pg_temp.g(11), pg_temp.d('C'), pg_temp.d('B'))));
reset role;
select is((select reply from t_r where k = 'p_closed'),
          jsonb_build_object('status', 'conflict', 'reason', 'store_closed', 'detachment_id', pg_temp.d('C'), 'detachment_name', 'pgTAP GCL Closed', 'end_date', to_jsonb('2026-10-31'::text)),
          'a cancel that would put the guard on a closed store: 3a''s store_closed conflict, passed through unchanged');
select is(pg_temp.world(11), (select w from t_pre where k = 'w11'), 'store_closed conflict: nothing written');
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('p_flag', pg_temp.cs(jsonb_set(pg_temp.plan(pg_temp.newer(11), pg_temp.g(11), pg_temp.d('C'), pg_temp.d('B')), '{employee,unassign_if_store_closed}', 'true')));
reset role;
-- R1-B6 (catches the confirm flag being forwarded: the newer loan would cancel and leave the guard borrowed at NO store, which the older loan's return cannot restore, so the guard is stranded)
select is((select reply from t_r where k = 'p_flag'),
          jsonb_build_object('status', 'conflict', 'reason', 'store_closed', 'detachment_id', pg_temp.d('C'), 'detachment_name', 'pgTAP GCL Closed', 'end_date', to_jsonb('2026-10-31'::text)),
          'the confirm flag is ignored here: the closed store stays the store_closed conflict');
select is(pg_temp.world(11), (select w from t_pre where k = 'w11'), 'confirm flag sent: nothing written, the guard keeps its store and both loans stay open');

-- ===== 9. text tripwires ===================================================================================================
create function pg_temp.code() returns text language sql as $f$
  select regexp_replace(pg_get_functiondef('public.gm_cancel_loan_safely(jsonb)'::regprocedure), '--[^\n]*', '', 'g')
$f$;
select cmp_ok((select count(*)::int from regexp_matches(pg_get_functiondef('public.gm_cancel_loan_safely(jsonb)'::regprocedure), 'RAISE EXCEPTION[^;]*;', 'g')),
              '>=', 2, 'the tripwire is not vacuous: the function has RAISE statements');
select is((select count(*)::int
             from regexp_matches(pg_get_functiondef('public.gm_cancel_loan_safely(jsonb)'::regprocedure), 'RAISE EXCEPTION[^;]*;', 'g') m
            where m[1] !~ 'ERRCODE = ''[0-9A-Z]{5}''' or m[1] ~ 'ERRCODE = ''P0001'''),
          0, 'every RAISE carries an explicit ERRCODE that is not P0001');
select ok(regexp_instr(pg_temp.code(), 'FROM public\.employees[^;]*FOR UPDATE') > 0
          and regexp_instr(pg_temp.code(), 'FROM public\.employees[^;]*FOR UPDATE') < regexp_instr(pg_temp.code(), 'FROM public\.guard_movement_reports[^;]*FOR UPDATE'),
          'lock order: the guard''s employees row is locked BEFORE any guard_movement_reports row');
select ok(pg_temp.code() ~ 'ORDER BY m\.id\s+FOR UPDATE', 'the guard''s open loans are locked ORDER BY id (the gm_return_borrowed order)');
select ok(regexp_instr(pg_temp.code(), 'ORDER BY m\.id\s+FOR UPDATE') < regexp_instr(pg_temp.code(), 'gm_commit_transition\(jsonb_build_object'),
          'the rule is evaluated and the locks are taken BEFORE gm_commit_transition is called');
select ok(position('_gm_require' in pg_temp.code()) > 0 and position('_gm_require' in pg_temp.code()) < regexp_instr(pg_temp.code(), 'FOR UPDATE'),
          'the Deployment gate comes before the first lock');
select ok(pg_temp.code() ~ 'RETURN public\.gm_commit_transition\(jsonb_build_object', 'every committed / conflict reply is gm_commit_transition''s own, returned unchanged');

select * from finish();
rollback;
