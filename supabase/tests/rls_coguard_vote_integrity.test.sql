-- Proof for the co-guard vote integrity migration (20261216100000_coguard_vote_integrity.sql; #2272 + strict vote ordering + request type
-- immutability + the approval stamp + the stuck-transfer table), executed as the REAL session roles (`set local role` inside pg_temp.run /
-- pg_temp.rpc + request.jwt.claims). Run by `supabase test db` (scripts/verify.mjs `db` step). The stuck-transfer SWEEP has its own file:
-- guard_request_stuck_sweep.test.sql.
--
-- THE HOLE. A supervisor who filed a swap could DELETE a co-guard's "disagree" vote row and insert a blank one (open_request_delete +
-- filer_seed_insert), the co-guard list came from the caller (p_coguards), a request's type could be changed after filing, and a vote could land
-- after the admin's decision. NOW: the votes are written ONLY by a SECURITY DEFINER trigger on guard_requests that derives the co-guards in SQL;
-- sessions have no INSERT / DELETE on the votes table; request_type is immutable for every role; EVERY update of a vote row (any role, any
-- column) takes the request row FOR SHARE NOWAIT and is skipped when the request is not open; approved_at is stamped by a trigger on every path.
-- FAILING FIRST (run against the schema before the migration): the filer / co-guard / admin DELETE rows deleted the disagree vote, the filer
-- INSERT passed, RPC filings with a short co-guard list seeded only that list, the type PATCH succeeded, a service_role vote change on an APPROVED
-- request landed, a vote row could be re-pointed at an approved request, and approved_at kept whatever the caller sent.
-- TWIN RULE: every refusal sits next to an ALLOW twin that differs in one fact. Synthetic fixtures only (.invalid addresses, fixed UUIDs);
-- everything rolls back. NOTE: now() is the transaction start in this file, so "a later approved_at" is shown by AGEING the first approval with a
-- privileged UPDATE of approved_at alone (the stamp trigger fires on status only).
begin;
create extension if not exists pgtap with schema extensions;
select plan(134);

insert into auth.users (id, email, aud, role) values
  ('c9c9c9c9-0000-4000-8000-0000000000a1', 'pgtap-ci-admin@pgtap.invalid',    'authenticated', 'authenticated'),
  ('c9c9c9c9-0000-4000-8000-0000000000b1', 'pgtap-ci-filer@pgtap.invalid',    'authenticated', 'authenticated'),
  ('c9c9c9c9-0000-4000-8000-0000000000b2', 'pgtap-ci-other@pgtap.invalid',    'authenticated', 'authenticated'),
  ('c9c9c9c9-0000-4000-8000-0000000000c1', 'pgtap-ci-coguard1@pgtap.invalid', 'authenticated', 'authenticated'),
  ('c9c9c9c9-0000-4000-8000-0000000000c2', 'pgtap-ci-coguard2@pgtap.invalid', 'authenticated', 'authenticated');
-- adm is a Deployment EDITOR (#2647 PR B): approving, flagging and PATCHing another user's request by a direct write needs Deployment edit; every admin-tier case below keeps its meaning as the editor's
update public.profiles set roles = array['admin', 'super_admin'], status = 'active' where id = 'c9c9c9c9-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['supervisor'], status = 'active'
 where id in ('c9c9c9c9-0000-4000-8000-0000000000b1', 'c9c9c9c9-0000-4000-8000-0000000000b2', 'c9c9c9c9-0000-4000-8000-0000000000c1', 'c9c9c9c9-0000-4000-8000-0000000000c2');

insert into public.clients (id, name) values ('c9c9c9c9-0000-4000-8000-0000000000d1', 'pgTAP CI Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('c9c9c9c9-0000-4000-8000-000000000001', 'pgTAP CI Store',       'NCR', 'Pgtap City', 'c9c9c9c9-0000-4000-8000-0000000000d1', '2025-01-01'),
  ('c9c9c9c9-0000-4000-8000-000000000002', 'pgTAP CI Other Store', 'NCR', 'Pgtap City', 'c9c9c9c9-0000-4000-8000-0000000000d1', '2025-01-01');
-- e1 = the subject guard, e2 = co-guard (user_id c1), e3 = co-guard (linked_user_ids c2), e4 = a co-guard with no login, e5 = a guard of ANOTHER store,
-- e6 = on_vacation_leave and e7 = suspended (both kept: leave / suspended co-guards still vote), f1..f8 = one guard per EXCLUDED status (dropped)
insert into public.employees (id, employee_type, status, detachment_id, user_id, linked_user_ids) values
  ('c9c9c9c9-0000-4000-8000-0000000000e1', 'guard', 'on_duty',         'c9c9c9c9-0000-4000-8000-000000000001', null, '{}'::uuid[]),
  ('c9c9c9c9-0000-4000-8000-0000000000e2', 'guard', 'on_duty',         'c9c9c9c9-0000-4000-8000-000000000001', 'c9c9c9c9-0000-4000-8000-0000000000c1', '{}'::uuid[]),
  ('c9c9c9c9-0000-4000-8000-0000000000e3', 'guard', 'on_duty',         'c9c9c9c9-0000-4000-8000-000000000001', null, array['c9c9c9c9-0000-4000-8000-0000000000c2']::uuid[]),
  ('c9c9c9c9-0000-4000-8000-0000000000e4', 'guard', 'on_duty',         'c9c9c9c9-0000-4000-8000-000000000001', null, '{}'::uuid[]),
  ('c9c9c9c9-0000-4000-8000-0000000000e5', 'guard', 'on_duty',         'c9c9c9c9-0000-4000-8000-000000000002', null, '{}'::uuid[]),
  ('c9c9c9c9-0000-4000-8000-0000000000e6', 'guard', 'on_vacation_leave', 'c9c9c9c9-0000-4000-8000-000000000001', null, '{}'::uuid[]),
  ('c9c9c9c9-0000-4000-8000-0000000000e7', 'guard', 'suspended',       'c9c9c9c9-0000-4000-8000-000000000001', null, '{}'::uuid[]),
  ('c9c9c9c9-0000-4000-8000-0000000000f1', 'guard', 'dismissed',       'c9c9c9c9-0000-4000-8000-000000000001', null, '{}'::uuid[]),
  ('c9c9c9c9-0000-4000-8000-0000000000f2', 'guard', 'backout',         'c9c9c9c9-0000-4000-8000-000000000001', null, '{}'::uuid[]),
  ('c9c9c9c9-0000-4000-8000-0000000000f3', 'guard', 'resigned',        'c9c9c9c9-0000-4000-8000-000000000001', null, '{}'::uuid[]),
  ('c9c9c9c9-0000-4000-8000-0000000000f4', 'guard', 'awol_permanent',  'c9c9c9c9-0000-4000-8000-000000000001', null, '{}'::uuid[]),
  ('c9c9c9c9-0000-4000-8000-0000000000f5', 'guard', 'deceased',        'c9c9c9c9-0000-4000-8000-000000000001', null, '{}'::uuid[]),
  ('c9c9c9c9-0000-4000-8000-0000000000f6', 'guard', 'awol_unverified', 'c9c9c9c9-0000-4000-8000-000000000001', null, '{}'::uuid[]),
  ('c9c9c9c9-0000-4000-8000-0000000000f7', 'guard', 'awol_confirmed',  'c9c9c9c9-0000-4000-8000-000000000001', null, '{}'::uuid[]),
  ('c9c9c9c9-0000-4000-8000-0000000000f8', 'guard', 'awol_notice_sent', 'c9c9c9c9-0000-4000-8000-000000000001', null, '{}'::uuid[]),
  -- e8 = a dismissed guard (never a co-guard) of the store: the subject of request 32, which is then MOVED to the other store (the store-match rule judges only a change of subject / store)
  ('c9c9c9c9-0000-4000-8000-0000000000e8', 'guard', 'dismissed',       'c9c9c9c9-0000-4000-8000-000000000001', null, '{}'::uuid[]),
  -- f9 = the filer's own employee row (user_id = fil; status dismissed, so never a co-guard and no derived set changes): the filing scope check of 20261221100000 (#2312)
  -- needs the filer to supervise the store. fil supervises BOTH stores so the foreign-store filings below are still refused by the SEED trigger (the rule under test), not by the scope check.
  ('c9c9c9c9-0000-4000-8000-0000000000f9', 'guard', 'dismissed',       'c9c9c9c9-0000-4000-8000-000000000001', 'c9c9c9c9-0000-4000-8000-0000000000b1', '{}'::uuid[]);
insert into public.detachment_supervisors (detachment_id, employee_id) values
  ('c9c9c9c9-0000-4000-8000-000000000001', 'c9c9c9c9-0000-4000-8000-0000000000f9'), ('c9c9c9c9-0000-4000-8000-000000000002', 'c9c9c9c9-0000-4000-8000-0000000000f9');

create function pg_temp.u(p text) returns uuid language sql immutable as $f$
  select case p when 'adm' then 'c9c9c9c9-0000-4000-8000-0000000000a1' when 'fil' then 'c9c9c9c9-0000-4000-8000-0000000000b1'
                when 'oth' then 'c9c9c9c9-0000-4000-8000-0000000000b2' when 'cg1' then 'c9c9c9c9-0000-4000-8000-0000000000c1'
                when 'cg2' then 'c9c9c9c9-0000-4000-8000-0000000000c2' end::uuid $f$;
create function pg_temp.e(n int) returns uuid language sql immutable as $f$ select ('c9c9c9c9-0000-4000-8000-0000000000e' || n::text)::uuid $f$;
create function pg_temp.q(n int) returns uuid language sql immutable as $f$ select ('f9f9f9f9-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
-- run p_sql as a real role and return the rows it touched: 'fil' / 'adm' / 'cg1' / ... = authenticated with that user's claims, 'svc' = service_role.
-- The role is set INSIDE the function, so a thrown error (throws_ok) rolls it back with the sub-transaction.
create function pg_temp.run(p_who text, p_sql text) returns bigint language plpgsql as $f$
declare c bigint;
begin
  if p_who = 'svc' then
    perform set_config('request.jwt.claims', '', true);
    set local role service_role;
  else
    perform set_config('request.jwt.claims', '{"sub":"' || pg_temp.u(p_who) || '","role":"authenticated"}', true);
    set local role authenticated;
  end if;
  execute p_sql;
  get diagnostics c = row_count;
  reset role;
  return c;
end $f$;
-- the same for a statement that returns one jsonb (an RPC call)
create function pg_temp.rpc(p_who text, p_sql text) returns jsonb language plpgsql as $f$
declare r jsonb;
begin
  perform set_config('request.jwt.claims', '{"sub":"' || pg_temp.u(p_who) || '","role":"authenticated"}', true);
  set local role authenticated;
  execute p_sql into r;
  reset role;
  return r;
end $f$;
-- request n (subject e1) of p_type in p_status filed by p_filer, written by the privileged connection (the seed trigger fires for an OPEN swap / consecutive-DO)
create function pg_temp.mkr(n int, p_type text, p_status text, p_filer text) returns void language plpgsql as $f$
begin
  insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted,
                                     approved_by, flagged_by, flagged_at)
  values (pg_temp.q(n), p_type, p_status, pg_temp.e(1), pg_temp.u(p_filer), 'c9c9c9c9-0000-4000-8000-000000000001',
          current_date + 20, case when p_type = 'consecutive_day_off' then current_date + 21 when p_type = 'transfer' then null else current_date + 20 end, current_date,
          case when p_status = 'approved' then pg_temp.u('adm') end,
          case when p_status = 'flagged' then pg_temp.u('adm') end, case when p_status = 'flagged' then now() end);
end $f$;
-- the votes of request n as 'e2:vote,e3:vote,...' (the last two characters of each co-guard id) and the derived set a fresh seed produces
create function pg_temp.vids(n int) returns text language sql as $f$
  select coalesce(string_agg(right(v.coguard_id::text, 2) || ':' || v.vote, ',' order by v.coguard_id), '-') from public.guard_request_coguard_votes v where v.request_id = pg_temp.q(n) $f$;
create function pg_temp.derived() returns text language sql as $f$ select 'e2:no_response,e3:no_response,e4:no_response,e6:no_response,e7:no_response' $f$;
create function pg_temp.vote_of(n int, p_co int) returns text language sql as $f$
  select v.vote from public.guard_request_coguard_votes v where v.request_id = pg_temp.q(n) and v.coguard_id = pg_temp.e(p_co) $f$;
-- the createRequest body, as the RPC takes it; p_mod overrides / adds keys
create function pg_temp.body(p_type text, p_filer text, p_reason text, p_mod jsonb default '{}'::jsonb) returns jsonb language sql as $f$
  select jsonb_build_object('request_type', p_type, 'status', 'pending', 'subject_guard_id', pg_temp.e(1), 'filing_supervisor_id', pg_temp.u(p_filer),
         'detachment_id', 'c9c9c9c9-0000-4000-8000-000000000001', 'start_date', current_date + 30, 'end_date', case when p_type = 'consecutive_day_off' then current_date + 31 else current_date + 30 end,
         'date_submitted', current_date, 'reason', p_reason) || p_mod $f$;
create function pg_temp.file(p_req jsonb, p_co uuid[] default null) returns text language sql as $f$ select format('select public.guard_request_file(%L::jsonb, %L::uuid[])', p_req, p_co) $f$;
-- the votes of the request filed under p_reason
create function pg_temp.vids_reason(p_reason text) returns text language sql as $f$
  select coalesce(string_agg(right(v.coguard_id::text, 2) || ':' || v.vote, ',' order by v.coguard_id), '-')
    from public.guard_request_coguard_votes v join public.guard_requests r on r.id = v.request_id where r.reason = p_reason $f$;
-- the transition RPC call (revise / approve / flag / cancel) and the snapshot the caller read
create function pg_temp.snap(n int, p_mod jsonb default '{}'::jsonb) returns jsonb language sql as $f$
  select jsonb_build_object('start_date', r.start_date, 'end_date', r.end_date, 'reason', r.reason) || p_mod from public.guard_requests r where r.id = pg_temp.q(n) $f$;
create function pg_temp.tr(n int, p_from text, p_upd jsonb, p_audit jsonb, p_exp jsonb default '{}'::jsonb, p_co uuid[] default null) returns text language sql as $f$
  select format('select public.guard_request_transition(%L, %L, %L::jsonb, %L::jsonb, %L::jsonb, %L::uuid[])', pg_temp.q(n), p_from, p_upd, p_audit, p_exp, p_co) $f$;
create function pg_temp.aud(p_role text, p_reason text default null) returns jsonb language sql as $f$ select jsonb_build_object('actor_role', p_role, 'reason', p_reason) $f$;
create function pg_temp.st(n int) returns text language sql as $f$
  select r.status || '|' || (r.start_date - current_date)::text || '|' || coalesce(r.approved_at::text, '-') from public.guard_requests r where r.id = pg_temp.q(n) $f$;
-- the "votes reset" audit rows of request n (written by the seed trigger when a re-seed discards cast votes): 'actor_role|<counts>' or '-'
create function pg_temp.rst(n int) returns text language sql as $f$
  select coalesce(string_agg(a.actor_role || '|' || substring(a.reason from '[0-9]+ agree and [0-9]+ disagree'), ',' order by a.occurred_at, a.id), '-')
    from public.guard_request_audit a where a.request_id = pg_temp.q(n) and a.reason like 'coguard votes reset:%' $f$;
create temp table kv (k text primary key, v text);
grant all on kv to authenticated, service_role;

-- ===== fixtures (privileged) =======================================================================================================
-- requests: 1 swap pending (delete / insert / ordering twins) · 2 swap pending (filer RPC revise) · 3 swap pending (insert twin) · 4 swap pending (date PATCH) ·
-- 5 swap flagged (resubmit, same dates) · 6 swap pending (admin flags, same dates) · 7 swap pending (RPC revise) · 8 transfer pending · 9 swap pending (type) ·
-- 10 swap APPROVED inserted approved · 11 swap CANCELLED inserted cancelled · 12 swap pending then approved (admin date PATCH) · 13 swap pending then approved (ordering) ·
-- 14 swap pending (co-guard votes) · 15 swap pending (re-pointing source) · 16 swap APPROVED, no votes (re-pointing target) · 17..19 pending for the admin approve stamps ·
-- 20 swap pending approved by RPC · 21 pending approved then undone (PATCH) · 22 swap approved→pending→approved (PATCH) · 23 swap approved→pending→approved (RPC) ·
-- 24 approved → cancelled · 25 pending for a filer forbidden write · 26 swap pending for the atomic rollback · 27 swap pending: admin RPC flag · 28 admin RPC approve · 29 admin RPC cancel ·
-- 30 consecutive-DO pending · 31 swap pending (store-match UPDATE twins) · 32 swap pending whose subject guard moved to the other store after filing
select pg_temp.mkr(1, 'swap_day_off', 'pending', 'fil');  select pg_temp.mkr(2, 'swap_day_off', 'pending', 'fil');  select pg_temp.mkr(3, 'swap_day_off', 'pending', 'fil');
select pg_temp.mkr(4, 'swap_day_off', 'pending', 'fil');  select pg_temp.mkr(5, 'swap_day_off', 'flagged', 'fil');  select pg_temp.mkr(6, 'swap_day_off', 'pending', 'fil');
select pg_temp.mkr(7, 'swap_day_off', 'pending', 'fil');  select pg_temp.mkr(8, 'transfer', 'pending', 'fil');      select pg_temp.mkr(9, 'swap_day_off', 'pending', 'fil');
select pg_temp.mkr(10, 'swap_day_off', 'approved', 'fil'); select pg_temp.mkr(11, 'swap_day_off', 'cancelled', 'fil');
select pg_temp.mkr(12, 'swap_day_off', 'pending', 'fil'); select pg_temp.mkr(13, 'swap_day_off', 'pending', 'fil'); select pg_temp.mkr(14, 'swap_day_off', 'pending', 'fil');
select pg_temp.mkr(15, 'swap_day_off', 'pending', 'fil'); select pg_temp.mkr(16, 'swap_day_off', 'approved', 'fil');
select pg_temp.mkr(17, 'swap_day_off', 'pending', 'fil'); select pg_temp.mkr(18, 'swap_day_off', 'pending', 'fil'); select pg_temp.mkr(19, 'swap_day_off', 'pending', 'fil');
select pg_temp.mkr(20, 'swap_day_off', 'pending', 'fil'); select pg_temp.mkr(21, 'swap_day_off', 'approved', 'fil'); select pg_temp.mkr(22, 'swap_day_off', 'pending', 'fil');
select pg_temp.mkr(23, 'swap_day_off', 'pending', 'fil'); select pg_temp.mkr(24, 'swap_day_off', 'approved', 'fil'); select pg_temp.mkr(25, 'swap_day_off', 'pending', 'fil');
select pg_temp.mkr(26, 'swap_day_off', 'pending', 'fil'); select pg_temp.mkr(27, 'swap_day_off', 'pending', 'fil'); select pg_temp.mkr(28, 'swap_day_off', 'pending', 'fil');
select pg_temp.mkr(29, 'swap_day_off', 'pending', 'fil'); select pg_temp.mkr(30, 'consecutive_day_off', 'pending', 'fil');
select pg_temp.mkr(31, 'swap_day_off', 'pending', 'fil');
insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted)
values (pg_temp.q(32), 'swap_day_off', 'pending', pg_temp.e(8), pg_temp.u('fil'), 'c9c9c9c9-0000-4000-8000-000000000001', current_date + 20, current_date + 20, current_date);
update public.employees set detachment_id = 'c9c9c9c9-0000-4000-8000-000000000002' where id = pg_temp.e(8);   -- request 32's subject moved to the other store AFTER filing
-- votes cast before the tests below (privileged): a disagree on request 1, an agree on the rows the date / reason / flag twins watch
update public.guard_request_coguard_votes set vote = 'disagree' where request_id = pg_temp.q(1) and coguard_id = pg_temp.e(2);
update public.guard_request_coguard_votes set vote = 'agree' where coguard_id = pg_temp.e(3) and request_id = any (array[pg_temp.q(2), pg_temp.q(4), pg_temp.q(5), pg_temp.q(6), pg_temp.q(7), pg_temp.q(12), pg_temp.q(26)]);
update public.guard_request_coguard_votes set vote = 'agree' where coguard_id = pg_temp.e(2) and request_id = any (array[pg_temp.q(9), pg_temp.q(13), pg_temp.q(15)]);
-- 12 and 13 are decided AFTER their votes were cast: the votes stay (a closed request is never re-seeded or cleaned)
update public.guard_requests set status = 'approved', approved_by = pg_temp.u('adm') where id = any (array[pg_temp.q(12), pg_temp.q(13)]);

-- ===== shape =======================================================================================================================
select has_trigger('public', 'guard_requests', 'guard_requests_seed_coguard_votes_ins', 'guard_requests carries the INSERT seed trigger');
select has_trigger('public', 'guard_requests', 'guard_requests_seed_coguard_votes_upd', 'guard_requests carries the re-seed trigger');
select has_trigger('public', 'guard_requests', 'guard_requests_type_immutable', 'guard_requests carries the request-type immutability trigger');
select has_trigger('public', 'guard_requests', 'guard_requests_z_approval_stamp', 'guard_requests carries the approval stamp trigger');
select has_trigger('public', 'guard_request_coguard_votes', 'guard_request_coguard_votes_open_lock', 'the votes table carries the ordering trigger');
select policies_are('public', 'guard_request_coguard_votes', array['scoped_read', 'coguard_vote_update'], 'the votes table has exactly scoped_read + coguard_vote_update (filer_seed_insert / open_request_delete are gone)');
select ok(has_table_privilege('authenticated', 'public.guard_request_coguard_votes', 'SELECT') and has_table_privilege('authenticated', 'public.guard_request_coguard_votes', 'UPDATE')
          and not has_table_privilege('authenticated', 'public.guard_request_coguard_votes', 'INSERT') and not has_table_privilege('authenticated', 'public.guard_request_coguard_votes', 'DELETE'),
          'authenticated holds SELECT + UPDATE on the votes table, no INSERT, no DELETE');
select is((select count(*)::int from public.notification_registry where source = 'admin' and key = 'guard_request.transfer_stuck'), 1, 'the admin notification kind guard_request.transfer_stuck is registered');
select is((select count(*)::int from pg_proc p where p.oid in (to_regprocedure('public.guard_request_transition(uuid,text,jsonb,jsonb,jsonb,uuid[])'), to_regprocedure('public.guard_request_file(jsonb,uuid[])'))
              and p.prosrc not like '%guard_request_coguard_votes%' and not p.prosecdef), 2, 'both RPCs keep their signatures, stay INVOKER and no longer touch the votes table');
select is((select count(*)::int from pg_proc p where p.pronamespace = 'public'::regnamespace
              and ((p.proname in ('guard_requests_seed_coguard_votes', 'guard_request_coguard_votes_open_lock') and p.prosecdef)
                or (p.proname in ('guard_requests_type_immutable', 'guard_requests_approval_stamp') and not p.prosecdef))
              and p.proconfig @> array['search_path=""']), 4, 'the seed + ordering functions are DEFINER, the type + stamp functions INVOKER, all four with an empty search_path');

-- ===== DELETE (Codex 8): nobody deletes a vote row =================================================================================
select throws_ok(format($s$ select pg_temp.run('fil', %L) $s$, format('delete from public.guard_request_coguard_votes where request_id = %L and vote = %L', pg_temp.q(1), 'disagree')),
                 '42501', null, 'DELETE DENY: the filer deletes the disagree vote of their own open request (it deleted 1 row before)');
select throws_ok(format($s$ select pg_temp.run('cg1', %L) $s$, format('delete from public.guard_request_coguard_votes where request_id = %L and vote = %L', pg_temp.q(1), 'disagree')),
                 '42501', null, 'DELETE DENY: the co-guard deletes their own disagree vote');
select throws_ok(format($s$ select pg_temp.run('adm', %L) $s$, format('delete from public.guard_request_coguard_votes where request_id = %L and vote = %L', pg_temp.q(1), 'disagree')),
                 '42501', null, 'DELETE DENY: an admin-tier user deletes the disagree vote (nobody deletes votes directly)');
select is(pg_temp.vote_of(1, 2), 'disagree', 'DELETE: the disagree row survived all three attempts');
-- ALLOW twin: a filer date revise through the RPC replaces the rows through the definer trigger (the agree on request 2 is reset)
select is(pg_temp.vids(2), 'e2:no_response,e3:agree,e4:no_response,e6:no_response,e7:no_response', 'fixture: request 2 carries an agree vote');
select is(pg_temp.rpc('fil', pg_temp.tr(2, 'pending', jsonb_build_object('start_date', current_date + 25, 'end_date', current_date + 25), pg_temp.aud('supervisor', 'revised'), pg_temp.snap(2))),
          '{"status":"ok"}'::jsonb, 'DELETE ALLOW twin: the filer revises the dates through the RPC');
select is(pg_temp.vids(2), pg_temp.derived(), 'DELETE ALLOW twin: the rows were replaced by the definer trigger (the agree is gone, the derived set is back)');
select is(pg_temp.rst(2), 'cron|1 agree and 0 disagree', 'AUDIT: the RPC revise that discarded one agree wrote ONE "votes reset" audit row with the counts, labelled with the system label (R1-B1, R2-F1)');

-- ===== INSERT ======================================================================================================================
delete from public.guard_request_coguard_votes where request_id = pg_temp.q(3) and coguard_id = pg_temp.e(4);
select throws_ok(format($s$ select pg_temp.run('fil', %L) $s$, format('insert into public.guard_request_coguard_votes (request_id, coguard_id, vote) values (%L, %L, %L)', pg_temp.q(3), pg_temp.e(4), 'no_response')),
                 '42501', null, 'INSERT DENY: the filer re-inserts a store co-guard row of their open request (the policy allowed it before)');
select is(pg_temp.run('svc', format('insert into public.guard_request_coguard_votes (request_id, coguard_id, vote) values (%L, %L, %L)', pg_temp.q(3), pg_temp.e(4), 'no_response')), 1::bigint,
          'INSERT ALLOW twin: service_role INSERT passes (the privilege is revoked from authenticated only)');

-- ===== filing: the database derives the co-guards (#2272) ==========================================================================
select is(pg_temp.rpc('fil', pg_temp.file(pg_temp.body('swap_day_off', 'fil', 'file subset'), array[pg_temp.e(2)]))->>'status', 'pending', 'ALLOW: the filer files a swap with a co-guard list of ONE guard');
select is(pg_temp.vids_reason('file subset'), pg_temp.derived(), 'the request carries the FULL derived set (store guards minus the subject, leave / suspended kept, every excluded status dropped), all no_response');
select is(pg_temp.rpc('fil', pg_temp.file(pg_temp.body('swap_day_off', 'fil', 'file empty'), '{}'::uuid[]))->>'status', 'pending', 'ALLOW: filed with an EMPTY list');
select is(pg_temp.vids_reason('file empty'), pg_temp.derived(), 'an empty list still seeds the full derived set');
select is(pg_temp.rpc('fil', pg_temp.file(pg_temp.body('swap_day_off', 'fil', 'file null')))->>'status', 'pending', 'ALLOW: filed with NO list');
select is(pg_temp.vids_reason('file null'), pg_temp.derived(), 'no list seeds the full derived set');
select is(pg_temp.rpc('fil', pg_temp.file(pg_temp.body('swap_day_off', 'fil', 'file foreign'), array[pg_temp.e(5), pg_temp.e(1)]))->>'status', 'pending', 'ALLOW: filed with a list of another store''s guard and the subject guard');
select is(pg_temp.vids_reason('file foreign'), pg_temp.derived(), 'a foreign list is ignored: the derived set, never the other store''s guard or the subject');
select is(pg_temp.rpc('fil', pg_temp.file(pg_temp.body('consecutive_day_off', 'fil', 'file consec'), array[pg_temp.e(2)]))->>'status', 'pending', 'ALLOW: a consecutive-DO request');
select is(pg_temp.vids_reason('file consec'), pg_temp.derived(), 'a consecutive-DO request is seeded too');
select is(pg_temp.rpc('fil', pg_temp.file(pg_temp.body('vacation_leave', 'fil', 'file vl', '{"end_date":"2099-01-02"}'), array[pg_temp.e(2)]))->>'status', 'pending', 'ALLOW: a vacation-leave request');
select is(pg_temp.vids_reason('file vl'), '-', 'a vacation-leave request has no votes (twin of the swap filings)');
-- the PostgREST shape: a direct INSERT by the filer seeds too (the trigger, not the RPC, owns the seed)
select is(pg_temp.run('fil', format($s$ insert into public.guard_requests (request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted, reason)
                                          values ('swap_day_off', 'pending', %L, %L, 'c9c9c9c9-0000-4000-8000-000000000001', current_date + 40, current_date + 40, current_date, 'file direct') $s$, pg_temp.e(1), pg_temp.u('fil'))),
          1::bigint, 'ALLOW: a direct PostgREST-shape INSERT of a swap by the filer');
select is(pg_temp.vids_reason('file direct'), pg_temp.derived(), 'a direct INSERT is seeded with the same derived set');
-- the store must be the subject guard's store (R1-F1): the filer cannot pick the electorate by naming another store
select throws_ok(pg_temp.file(pg_temp.body('swap_day_off', 'fil', 'file foreign store', '{"detachment_id":"c9c9c9c9-0000-4000-8000-000000000002"}')), '42501', null,
                 'DENY: the filer RPC files a swap whose subject guard (store 1) is filed against store 2 (twin: the swap filings above)');
select is((select count(*)::int from public.guard_requests where reason = 'file foreign store'), 0, 'DENY: ... no request row was written');
select throws_ok(pg_temp.file(pg_temp.body('consecutive_day_off', 'fil', 'file foreign consec', '{"detachment_id":"c9c9c9c9-0000-4000-8000-000000000002"}')), '42501', null,
                 'DENY: the same for a consecutive-DO request (twin: file consec)');
select throws_ok(format($s$ select pg_temp.run('fil', %L) $s$, format($i$ insert into public.guard_requests (request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted, reason)
                                          values ('swap_day_off', 'pending', %L, %L, 'c9c9c9c9-0000-4000-8000-000000000002', current_date + 41, current_date + 41, current_date, 'file direct foreign') $i$, pg_temp.e(1), pg_temp.u('fil'))),
                 '42501', null, 'DENY: a direct PostgREST-shape INSERT with a foreign store (twin: file direct)');
select is((select count(*)::int from public.guard_requests where reason = 'file direct foreign'), 0, 'DENY: ... no request row was written');
-- filed by the ADMIN since 20261221100000 (#2312): a non-admin filer must now supervise the store AND the guard must belong to it for every type, so the supervisor version of this filing is refused by the filer guard (rls_guard_requests_filer_guard.test.sql); the point here is only that the SEED trigger's store-match rule does not judge a type without co-guards
select is(pg_temp.rpc('adm', pg_temp.file(pg_temp.body('vacation_leave', 'adm', 'file vl foreign', '{"end_date":"2099-01-02","detachment_id":"c9c9c9c9-0000-4000-8000-000000000002"}')))->>'status', 'pending',
          'ALLOW twin: a vacation-leave request has no co-guards, so the store-match rule does not judge it');
select throws_ok(format($s$ select pg_temp.run('adm', %L) $s$, format($i$ insert into public.guard_requests (request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted, reason)
                                          values ('swap_day_off', 'pending', %L, %L, 'c9c9c9c9-0000-4000-8000-000000000002', current_date + 42, current_date + 42, current_date, 'adm foreign') $i$, pg_temp.e(1), pg_temp.u('adm'))),
                 '42501', null, 'DENY: an admin-tier INSERT with a foreign store is refused too (every role)');
select is(pg_temp.run('adm', format($i$ insert into public.guard_requests (request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted, reason)
                                          values ('swap_day_off', 'pending', %L, %L, 'c9c9c9c9-0000-4000-8000-000000000001', current_date + 42, current_date + 42, current_date, 'adm own store') $i$, pg_temp.e(1), pg_temp.u('adm'))),
          1::bigint, 'ALLOW twin: the same admin-tier INSERT with the subject''s own store');

-- ===== a direct date PATCH re-seeds; twins keep the votes ==========================================================================
select is(pg_temp.vids(4), 'e2:no_response,e3:agree,e4:no_response,e6:no_response,e7:no_response', 'fixture: request 4 carries an agree vote');
select is(pg_temp.run('fil', format('update public.guard_requests set start_date = start_date + 1, end_date = end_date + 1 where id = %L', pg_temp.q(4))), 1::bigint, 'a direct date PATCH by the filer');
select is(pg_temp.vids(4), pg_temp.derived(), 'ALLOW: the direct date PATCH RESET the votes to the derived set (a vote cannot be kept across a date change)');
-- R1-B1: a re-seed that discards cast votes leaves ONE audit row (actor = the caller) carrying only the counts; one with nothing to discard leaves none
select is(pg_temp.rst(4), 'cron|1 agree and 0 disagree', 'AUDIT: the filer''s direct date PATCH discarded one agree: ONE "votes reset" audit row with the counts, labelled with the system label (R2-F1: never the caller''s own role)');
select is((select a.actor_id from public.guard_request_audit a where a.request_id = pg_temp.q(4) and a.reason like 'coguard votes reset:%'), pg_temp.u('fil'), 'AUDIT: ... the actor is the caller');
-- R2-F1: the row is system-labelled and no session can write a system-labelled row, so neither the filer nor an admin-tier user can fabricate one
select throws_ok(format($s$ select pg_temp.run('fil', %L) $s$, format($i$ insert into public.guard_request_audit (request_id, from_status, to_status, actor_id, actor_role, reason)
                                          values (%L, 'pending', 'pending', %L, 'cron', 'coguard votes reset: 5 agree and 0 disagree vote(s) discarded when the request dates, store or subject changed') $i$, pg_temp.q(4), pg_temp.u('fil'))),
                 '42501', null, 'DENY: the filer inserts a row identical to the trigger''s "votes reset" row (system label, own actor_id, current status)');
select throws_ok(format($s$ select pg_temp.run('adm', %L) $s$, format($i$ insert into public.guard_request_audit (request_id, from_status, to_status, actor_id, actor_role, reason)
                                          values (%L, 'pending', 'pending', %L, 'cron', 'coguard votes reset: 5 agree and 0 disagree vote(s) discarded when the request dates, store or subject changed') $i$, pg_temp.q(4), pg_temp.u('adm'))),
                 '42501', null, 'DENY: an admin-tier session inserts the same system-labelled row');
select is(pg_temp.run('fil', format('update public.guard_requests set start_date = start_date + 1, end_date = end_date + 1 where id = %L', pg_temp.q(3))), 1::bigint, 'twin: a direct date PATCH of request 3 whose votes are all no_response');
select is(pg_temp.rst(3), '-', 'AUDIT twin: ... nothing was discarded, so no audit row');
select is(pg_temp.run('adm', format('update public.guard_requests set start_date = start_date + 1, end_date = end_date + 1 where id = %L', pg_temp.q(1))), 1::bigint, 'an admin-tier date PATCH of request 1 (it carries a disagree vote)');
select is(pg_temp.rst(1), 'cron|0 agree and 1 disagree', 'AUDIT: ... one audit row, labelled with the system label (not admin), with the disagree count');
select is(pg_temp.run('fil', format($s$ update public.guard_requests set reason = 'only the reason' where id = %L $s$, pg_temp.q(5))), 1::bigint, 'twin: a reason-only PATCH of request 5 (flagged)');
select is(pg_temp.vote_of(5, 3), 'agree', 'twin: ... the votes are unchanged');
select is(pg_temp.run('fil', format('update public.guard_requests set status = %L, flagged_at = null, flagged_by = null where id = %L', 'pending', pg_temp.q(5))), 1::bigint, 'twin: the filer un-flags (resubmits) request 5 with the same dates');
select is(pg_temp.vote_of(5, 3), 'agree', 'twin: ... the votes are unchanged');
select is(pg_temp.rst(5), '-', 'AUDIT twin: ... and no audit row (nothing was discarded)');
select is(pg_temp.run('adm', format('update public.guard_requests set status = %L, flagged_at = now(), flagged_by = %L where id = %L', 'flagged', pg_temp.u('adm'), pg_temp.q(6))), 1::bigint, 'twin: the admin flags request 6 (same dates)');
select is(pg_temp.vote_of(6, 3), 'agree', 'twin: ... the votes are unchanged');
-- the RPC revise: a subset list is ignored, the dates change => the full derived set; unchanged dates => kept
select is(pg_temp.rpc('fil', pg_temp.tr(7, 'pending', jsonb_build_object('start_date', current_date + 26, 'end_date', current_date + 26), pg_temp.aud('supervisor', 'revised'), pg_temp.snap(7), array[pg_temp.e(2)])),
          '{"status":"ok"}'::jsonb, 'ALLOW: an RPC revise that sends a co-guard list of ONE guard (accepted and ignored, no 22023)');
select is(pg_temp.vids(7), pg_temp.derived(), 'the dates changed: the FULL derived set, whatever list was sent');
select is(pg_temp.rpc('fil', pg_temp.tr(7, 'pending', jsonb_build_object('reason', 'now with a reason'), pg_temp.aud('supervisor', 'edited'), pg_temp.snap(7), array[pg_temp.e(2)])),
          '{"status":"ok"}'::jsonb, 'twin: an RPC edit of the reason only, with a list');
select is(pg_temp.vids(7), pg_temp.derived(), 'twin: unchanged dates keep the rows');

-- ===== the store must be the subject guard's store: UPDATE (R1-F1) ===============================================================
select throws_ok(format($s$ select pg_temp.run('adm', %L) $s$, format('update public.guard_requests set detachment_id = %L where id = %L', 'c9c9c9c9-0000-4000-8000-000000000002', pg_temp.q(31))),
                 '42501', null, 'DENY: an UPDATE that moves a swap to a store that is not its subject guard''s');
select throws_ok(format($s$ select pg_temp.run('adm', %L) $s$, format('update public.guard_requests set subject_guard_id = %L where id = %L', pg_temp.e(5), pg_temp.q(31))),
                 '42501', null, 'DENY: an UPDATE that swaps the subject for a guard of another store');
select is((select r.subject_guard_id::text || '|' || r.detachment_id::text from public.guard_requests r where r.id = pg_temp.q(31)), pg_temp.e(1)::text || '|c9c9c9c9-0000-4000-8000-000000000001', 'DENY: ... subject and store are unchanged');
select is(pg_temp.run('adm', format('update public.guard_requests set subject_guard_id = %L where id = %L', pg_temp.e(4), pg_temp.q(31))), 1::bigint, 'ALLOW twin: an UPDATE that swaps the subject for a guard of the SAME store');
select is(pg_temp.run('fil', format('update public.guard_requests set start_date = start_date + 1, end_date = end_date + 1 where id = %L', pg_temp.q(32))), 1::bigint,
          'ALLOW: an unrelated edit (dates) of a request whose subject guard was moved to another store after filing still passes (only a change of subject / store is judged)');
select is(pg_temp.run('adm', format('update public.guard_requests set detachment_id = %L where id = %L', 'c9c9c9c9-0000-4000-8000-000000000002', pg_temp.q(32))), 1::bigint,
          'ALLOW twin: ... and so does moving that request to the store its subject guard is now in');
-- #2321 (20261221100000): only an OPEN request is judged. A store merge / duplicate repair that re-points closed requests must not abort on a guard who is not at the new store
-- (twin of the DENY on pending request 31 above: same UPDATE, same foreign store, only the request status differs). Run as service_role, the real store-merge / repair path:
-- since the freeze (same migration) an admin-tier SESSION may no longer re-point a closed swap at all (rls_guard_requests_filer_guard.test.sql); the seed-trigger point stays.
select is(pg_temp.run('svc', format('update public.guard_requests set detachment_id = %L where id = %L', 'c9c9c9c9-0000-4000-8000-000000000002', pg_temp.q(10))), 1::bigint,
          '#2321 ALLOW: re-pointing an APPROVED swap to a store its subject guard is not in is not judged (closed requests are history)');
select is(pg_temp.run('svc', format('update public.guard_requests set detachment_id = %L where id = %L', 'c9c9c9c9-0000-4000-8000-000000000002', pg_temp.q(11))), 1::bigint,
          '#2321 ALLOW: the same for a CANCELLED swap');

-- ===== request type immutability (Codex 2) =========================================================================================
select throws_ok(format($s$ select pg_temp.run('adm', %L) $s$, format('update public.guard_requests set request_type = %L where id = %L', 'swap_day_off', pg_temp.q(8))),
                 '42501', null, 'DENY: an admin-tier user changes a pending transfer into a swap (a swap with no votes)');
select is(pg_temp.vids(8), '-', 'DENY: ... no votes were created');
select throws_ok(format($s$ select pg_temp.run('adm', %L) $s$, format('update public.guard_requests set request_type = %L, end_date = start_date + 3 where id = %L', 'vacation_leave', pg_temp.q(9))),
                 '42501', null, 'DENY: an admin-tier user changes a swap into a vacation leave (stale votes)');
select is(pg_temp.vids(9), 'e2:agree,e3:no_response,e4:no_response,e6:no_response,e7:no_response', 'DENY: ... the votes are kept');
select throws_ok(format($s$ select pg_temp.run('svc', %L) $s$, format('update public.guard_requests set request_type = %L where id = %L', 'vacation_leave', pg_temp.q(9))),
                 '42501', null, 'DENY: service_role cannot change the type either (every role)');
select is(pg_temp.run('adm', format($s$ update public.guard_requests set reason = 'type twin' where id = %L $s$, pg_temp.q(9))), 1::bigint, 'ALLOW twin: the admin PATCHes the reason of the same request');

-- ===== closed requests are never seeded / re-seeded ===============================================================================
select is(pg_temp.vids(10) || '|' || pg_temp.vids(11), '-|-', 'an APPROVED and a CANCELLED swap inserted privileged get no votes');
select is(pg_temp.run('svc', format('update public.guard_requests set start_date = start_date + 2, end_date = end_date + 2 where id = %L', pg_temp.q(12))), 1::bigint, 'a service_role date PATCH of an APPROVED request (an admin-tier session is refused since the freeze: rls_guard_requests_filer_guard.test.sql)');
select is(pg_temp.vids(12), 'e2:no_response,e3:agree,e4:no_response,e6:no_response,e7:no_response', 'the votes of the approved request are untouched (closed requests are never re-seeded)');

-- ===== ordering trigger, single session (Codex 1): every update of a vote row of a closed request is skipped =======================
select is(pg_temp.run('svc', format('update public.guard_request_coguard_votes set vote = %L where request_id = %L and coguard_id = %L', 'disagree', pg_temp.q(13), pg_temp.e(3))), 0::bigint, 'DENY: service_role changes a vote of an APPROVED request: 0 rows');
select is(pg_temp.run('svc', format('update public.guard_request_coguard_votes set vote = vote where request_id = %L and coguard_id = %L', pg_temp.q(13), pg_temp.e(3))), 0::bigint, 'DENY: a same-value update of a vote of an APPROVED request: 0 rows');
select is(pg_temp.run('svc', format('update public.guard_request_coguard_votes set voted_at = now() where request_id = %L and coguard_id = %L', pg_temp.q(13), pg_temp.e(3))), 0::bigint, 'DENY: a voted_at-only update of a vote of an APPROVED request: 0 rows');
select is(pg_temp.vote_of(13, 3) || '|' || (select (voted_at is null)::text from public.guard_request_coguard_votes where request_id = pg_temp.q(13) and coguard_id = pg_temp.e(3)), 'no_response|true', 'DENY: the row is exactly as it was');
select is(pg_temp.run('svc', format('update public.guard_request_coguard_votes set vote = %L where request_id = %L and coguard_id = %L', 'disagree', pg_temp.q(14), pg_temp.e(3))), 1::bigint, 'ALLOW twin: the same vote change on the OPEN request 14: 1 row');
select is(pg_temp.run('svc', format('update public.guard_request_coguard_votes set vote = vote where request_id = %L and coguard_id = %L', pg_temp.q(14), pg_temp.e(3))), 1::bigint, 'ALLOW twin: a same-value update on the open request: 1 row');
select is(pg_temp.run('svc', format('update public.guard_request_coguard_votes set voted_at = now() where request_id = %L and coguard_id = %L', pg_temp.q(14), pg_temp.e(3))), 1::bigint, 'ALLOW twin: a voted_at-only update on the open request: 1 row');
select is(pg_temp.run('cg1', format('update public.guard_request_coguard_votes set vote = %L where request_id = %L and coguard_id = %L', 'no_response', pg_temp.q(14), pg_temp.e(2))), 1::bigint,
          'ALLOW: the co-guard''s same-value PATCH on the OPEN request still writes the row (it is allowed while open)');
select is((select (voted_at = now())::text from public.guard_request_coguard_votes where request_id = pg_temp.q(14) and coguard_id = pg_temp.e(2)), 'true', 'ALLOW: ... voted_at = now() (the column guard still forces it)');

-- ===== a vote row cannot be re-pointed (Codex R2-5) ================================================================================
select throws_ok(format($s$ select pg_temp.run('svc', %L) $s$, format('update public.guard_request_coguard_votes set request_id = %L where request_id = %L and coguard_id = %L', pg_temp.q(16), pg_temp.q(15), pg_temp.e(2))),
                 '42501', null, 'DENY: service_role moves a vote from an open request to an APPROVED one (the destination key is free)');
select is(pg_temp.vote_of(15, 2) || '|' || coalesce(pg_temp.vote_of(16, 2), '-'), 'agree|-', 'DENY: the source row is unchanged and the approved request got none');
select throws_ok(format($s$ select pg_temp.run('svc', %L) $s$, format('update public.guard_request_coguard_votes set coguard_id = %L where request_id = %L and coguard_id = %L', pg_temp.e(5), pg_temp.q(15), pg_temp.e(2))),
                 '42501', null, 'DENY: service_role re-points a vote to another co-guard');
select is(pg_temp.run('svc', format('update public.guard_request_coguard_votes set vote = %L where request_id = %L and coguard_id = %L', 'disagree', pg_temp.q(15), pg_temp.e(2))), 1::bigint, 'ALLOW twin: service_role changes the vote on the open request');

-- ===== the approval stamp (3c): approved_at is the server's, on every path =========================================================
select is(pg_temp.run('adm', format('update public.guard_requests set status = %L, approved_by = %L where id = %L', 'approved', pg_temp.u('adm'), pg_temp.q(17))), 1::bigint, 'admin PATCH pending -> approved with approved_at OMITTED');
select is(pg_temp.run('adm', format('update public.guard_requests set status = %L, approved_by = %L, approved_at = null where id = %L', 'approved', pg_temp.u('adm'), pg_temp.q(18))), 1::bigint, 'admin PATCH pending -> approved with approved_at NULL');
select is(pg_temp.run('adm', format('update public.guard_requests set status = %L, approved_by = %L, approved_at = %L where id = %L', 'approved', pg_temp.u('adm'), '2020-01-01T00:00:00Z', pg_temp.q(19))), 1::bigint, 'admin PATCH pending -> approved with a PAST approved_at');
select is((select count(*)::int from public.guard_requests where id = any (array[pg_temp.q(17), pg_temp.q(18), pg_temp.q(19)]) and approved_at = now()), 3, 'all three: approved_at is the transaction''s now(), whatever was sent');
select is(pg_temp.rpc('adm', pg_temp.tr(20, 'pending', jsonb_build_object('status', 'approved', 'approved_by', pg_temp.u('adm')), pg_temp.aud('admin'), pg_temp.snap(20)))->>'status', 'ok', 'RPC approve with approved_at omitted');
select is((select (approved_at = now() and approved_by = pg_temp.u('adm'))::text from public.guard_requests where id = pg_temp.q(20)), 'true', 'RPC approve: approved_at stamped by the trigger, approved_by the caller');
-- undo: both fields cleared even when a PATCH sends the old values back
select is(pg_temp.run('adm', format('update public.guard_requests set status = %L, approved_at = %L, approved_by = %L where id = %L', 'pending', '2020-01-01T00:00:00Z', pg_temp.u('adm'), pg_temp.q(21))), 1::bigint, 'admin PATCH approved -> pending sending an OLD approved_at / approved_by');
select is((select (approved_at is null and approved_by is null)::text from public.guard_requests where id = pg_temp.q(21)), 'true', 'both fields are NULL after the undo');
-- approve -> undo -> re-approve: a NEW approved_at (the first approval is aged with a privileged approved_at-only UPDATE, which the status trigger ignores)
select pg_temp.run('adm', format('update public.guard_requests set status = %L, approved_by = %L where id = %L', 'approved', pg_temp.u('adm'), pg_temp.q(22)));
update public.guard_requests set approved_at = approved_at - interval '3 days' where id = pg_temp.q(22);
select set_config('t.aged22', (select approved_at::text from public.guard_requests where id = pg_temp.q(22)), true);
select pg_temp.run('adm', format('update public.guard_requests set status = %L, approved_at = null, approved_by = null where id = %L', 'pending', pg_temp.q(22)));
select pg_temp.run('adm', format('update public.guard_requests set status = %L, approved_by = %L where id = %L', 'approved', pg_temp.u('adm'), pg_temp.q(22)));
select ok((select approved_at > current_setting('t.aged22')::timestamptz from public.guard_requests where id = pg_temp.q(22)), 'approve -> undo -> re-approve (admin PATCH): a strictly later approved_at');
select pg_temp.run('adm', format('update public.guard_requests set status = %L, approved_by = %L where id = %L', 'approved', pg_temp.u('adm'), pg_temp.q(23)));
update public.guard_requests set approved_at = approved_at - interval '3 days' where id = pg_temp.q(23);
select set_config('t.aged23', (select approved_at::text from public.guard_requests where id = pg_temp.q(23)), true);
select pg_temp.rpc('adm', pg_temp.tr(23, 'approved', jsonb_build_object('status', 'pending', 'approved_at', null, 'approved_by', null), pg_temp.aud('admin')));
select pg_temp.rpc('adm', pg_temp.tr(23, 'pending', '{"status":"approved"}', pg_temp.aud('admin'), pg_temp.snap(23)));
select ok((select approved_at > current_setting('t.aged23')::timestamptz from public.guard_requests where id = pg_temp.q(23)), 'approve -> undo -> re-approve (RPC): a strictly later approved_at');
-- approved -> cancelled keeps both (history)
select is(pg_temp.run('adm', format('update public.guard_requests set status = %L, cancelled_at = now(), cancelled_by = %L, cancelled_actor_role = %L where id = %L', 'cancelled', pg_temp.u('adm'), 'admin', pg_temp.q(24))), 1::bigint, 'admin cancels an approved request');
select is((select (approved_at is not null and approved_by is not null)::text from public.guard_requests where id = pg_temp.q(24)), 'true', 'approved -> cancelled keeps approved_at and approved_by (history)');
-- service_role INSERT with status approved and NULL approved_at
select is(pg_temp.run('svc', format($s$ insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted, approved_at)
                                          values (%L, 'transfer', 'approved', %L, %L, 'c9c9c9c9-0000-4000-8000-000000000001', current_date + 20, null, current_date, null) $s$, pg_temp.q(40), pg_temp.e(1), pg_temp.u('fil'))),
          1::bigint, 'service_role INSERTs an approved transfer with a NULL approved_at');
select is((select (approved_at = now())::text from public.guard_requests where id = pg_temp.q(40)), 'true', 'the INSERT is stamped too (no approved row born after the migration has a NULL approved_at)');
-- the filer's own forbidden status write is still the filer guard's 42501 (the stamp trigger fires after it)
select throws_ok(format($s$ select pg_temp.run('fil', %L) $s$, format('update public.guard_requests set status = %L where id = %L', 'approved', pg_temp.q(25))), '42501', null, 'DENY: a filer approving their own request is still refused by the filer write guard');
select is(pg_temp.st(25), 'pending|20|-', 'DENY: ... nothing was written, no approved_at stamped (twin: the admin approvals above)');

-- ===== the co-guard votes their own row only =======================================================================================
select is(pg_temp.run('cg1', format('update public.guard_request_coguard_votes set vote = %L where request_id = %L and coguard_id = %L', 'agree', pg_temp.q(14), pg_temp.e(2))), 1::bigint, 'ALLOW: a co-guard matched by user_id votes on their own row');
select is(pg_temp.run('cg1', format('update public.guard_request_coguard_votes set vote = %L where request_id = %L and coguard_id = %L', 'agree', pg_temp.q(14), pg_temp.e(3))), 0::bigint, 'DENY: ... on SOMEONE ELSE''S row: 0 rows');
select is(pg_temp.run('cg2', format('update public.guard_request_coguard_votes set vote = %L where request_id = %L and coguard_id = %L', 'agree', pg_temp.q(14), pg_temp.e(3))), 1::bigint, 'ALLOW: a co-guard matched through linked_user_ids votes on their own row');
select is(pg_temp.run('cg2', format('update public.guard_request_coguard_votes set vote = %L where request_id = %L and coguard_id = %L', 'agree', pg_temp.q(14), pg_temp.e(2))), 0::bigint, 'DENY: ... and not on the other co-guard''s row: 0 rows');
select is(pg_temp.run('cg1', format('update public.guard_request_coguard_votes set vote = %L where request_id = %L and coguard_id = %L', 'agree', pg_temp.q(13), pg_temp.e(2))), 0::bigint, 'DENY: their own row on an APPROVED request: 0 rows (twin: the open request 14)');

-- ===== atomic rollback: a refused audit row rolls the whole revise back (the re-seed included) =====================================
select throws_ok(format($s$ select pg_temp.rpc('fil', %L) $s$, pg_temp.tr(26, 'pending', jsonb_build_object('start_date', current_date + 33, 'end_date', current_date + 33), pg_temp.aud('supervisor', 'materialization x'), pg_temp.snap(26))),
                 '42501', null, 'DENY: a revise whose audit row is refused (reserved wording) raises');
select is(pg_temp.st(26) || '|' || pg_temp.vids(26), 'pending|20|-|e2:no_response,e3:agree,e4:no_response,e6:no_response,e7:no_response', 'DENY: dates and votes are unchanged (the seed rolled back with the call; twin: the revise of request 2)');

-- ===== admin RPC approve / flag / cancel are unaffected; votes kept ================================================================
select is(pg_temp.rpc('adm', pg_temp.tr(27, 'pending', jsonb_build_object('status', 'flagged', 'admin_note', 'look'), pg_temp.aud('admin', 'look')))->>'status', 'ok', 'ALLOW: the admin flags through the RPC');
select is(pg_temp.rpc('adm', pg_temp.tr(28, 'pending', '{"status":"approved"}', pg_temp.aud('admin'), pg_temp.snap(28)))->>'status', 'ok', 'ALLOW: the admin approves through the RPC');
select is(pg_temp.rpc('adm', pg_temp.tr(29, 'pending', jsonb_build_object('status', 'cancelled', 'cancelled_at', now(), 'cancelled_by', pg_temp.u('adm'), 'cancelled_actor_role', 'admin'), pg_temp.aud('admin', 'x')))->>'status', 'ok', 'ALLOW: the admin cancels through the RPC');
select is(pg_temp.vids(27) || '|' || pg_temp.vids(28) || '|' || pg_temp.vids(29), pg_temp.derived() || '|' || pg_temp.derived() || '|' || pg_temp.derived(), 'flag / approve / cancel keep the votes (decided requests keep their history)');
select is(pg_temp.vids(30), pg_temp.derived(), 'a consecutive-DO request fixture was seeded');

-- ===== privileges ==================================================================================================================
select is((select count(*)::int from unnest(array['public.guard_requests_seed_coguard_votes()', 'public.guard_requests_type_immutable()', 'public.guard_requests_approval_stamp()',
                                                    'public.guard_request_coguard_votes_open_lock()', 'public.guard_request_stuck_sweep(integer)']) f
            where has_function_privilege('anon', f::regprocedure, 'execute') or has_function_privilege('authenticated', f::regprocedure, 'execute')), 0,
          'none of the four trigger functions or the sweep is executable by anon or authenticated');
select is((select count(*)::int from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
            where p.oid in (to_regprocedure('public.guard_requests_seed_coguard_votes()'), to_regprocedure('public.guard_requests_type_immutable()'), to_regprocedure('public.guard_requests_approval_stamp()'),
                            to_regprocedure('public.guard_request_coguard_votes_open_lock()'), to_regprocedure('public.guard_request_stuck_sweep(integer)')) and a.grantee = 0), 0,
          'PUBLIC holds no EXECUTE on any of them');
select is(has_function_privilege('service_role', 'public.guard_request_stuck_sweep(integer)', 'execute')
          and not has_function_privilege('service_role', 'public.guard_requests_seed_coguard_votes()', 'execute'), true, 'service_role may call the sweep; the trigger functions are executable by nobody (a trigger fires without EXECUTE)');
select throws_ok($s$ select pg_temp.rpc('adm', 'select public.guard_request_stuck_sweep(7)::text') $s$, '42501', null, 'DENY: authenticated (even an admin-tier user) calls the sweep: 42501');
-- the stuck table: closed to sessions; service_role reads and stamps only (the repo's default ACLs, after the replay)
insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, date_submitted, approved_by)
values (pg_temp.q(50), 'transfer', 'approved', pg_temp.e(1), pg_temp.u('fil'), 'c9c9c9c9-0000-4000-8000-000000000001', current_date - 12, current_date - 20, pg_temp.u('adm'));
insert into public.guard_request_stuck_transfers (request_id, approved_at, night_count, first_night, last_night)
select id, approved_at, 7, current_date - 7, current_date - 1 from public.guard_requests where id = pg_temp.q(50);
select throws_ok(format($s$ select pg_temp.run('fil', %L) $s$, 'select 1 from public.guard_request_stuck_transfers'), '42501', null, 'DENY: authenticated reads the stuck table: 42501');
select throws_ok(format($s$ select pg_temp.run('svc', %L) $s$, format('insert into public.guard_request_stuck_transfers (request_id, approved_at, night_count, first_night, last_night) values (%L, now(), 7, current_date, current_date)', pg_temp.q(40))),
                 '42501', null, 'DENY: service_role INSERT into the stuck table (the sweep is the only writer)');
select throws_ok(format($s$ select pg_temp.run('svc', %L) $s$, 'delete from public.guard_request_stuck_transfers'), '42501', null, 'DENY: service_role DELETE from the stuck table');
select throws_ok(format($s$ select pg_temp.run('svc', %L) $s$, 'update public.guard_request_stuck_transfers set stuck_at = null'), '42501', null, 'DENY: a table-wide UPDATE (stuck_at is the sweep''s)');
select throws_ok(format($s$ select pg_temp.run('svc', %L) $s$, 'update public.guard_request_stuck_transfers set night_count = 1'), '42501', null, 'DENY: UPDATE of night_count');
select is(pg_temp.run('svc', 'select 1 from public.guard_request_stuck_transfers'), 1::bigint, 'ALLOW twin: service_role SELECT');
select is(pg_temp.run('svc', 'update public.guard_request_stuck_transfers set supervisor_notified_at = now(), admin_notified_at = now()'), 1::bigint, 'ALLOW twin: service_role UPDATE of the two stamp columns');
select is((select array[has_table_privilege('service_role', 'public.guard_request_stuck_transfers', 'SELECT'), has_table_privilege('service_role', 'public.guard_request_stuck_transfers', 'INSERT'),
                        has_table_privilege('service_role', 'public.guard_request_stuck_transfers', 'DELETE'), has_table_privilege('service_role', 'public.guard_request_stuck_transfers', 'UPDATE'),
                        has_column_privilege('service_role', 'public.guard_request_stuck_transfers', 'night_count', 'UPDATE'),
                        has_column_privilege('service_role', 'public.guard_request_stuck_transfers', 'supervisor_notified_at', 'UPDATE'),
                        has_column_privilege('service_role', 'public.guard_request_stuck_transfers', 'admin_notified_at', 'UPDATE'),
                        has_table_privilege('authenticated', 'public.guard_request_stuck_transfers', 'SELECT'), has_table_privilege('anon', 'public.guard_request_stuck_transfers', 'SELECT')]),
          array[true, false, false, false, false, true, true, false, false], 'has_table_privilege / has_column_privilege: service_role = SELECT + UPDATE(two stamp columns) only; authenticated and anon nothing');

select * from finish();
rollback;
