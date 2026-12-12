-- RLS proof for guard_request_coguard_votes (#2216; migrations 20261213100000 + 20261213100001, tightened by 20261216100000 / #2272), executed as the
-- REAL session roles (`set local role` + request.jwt.claims). Run by `supabase test db` (scripts/verify.mjs `db` step).
--
-- HISTORY. #2216: the old policies admitted any active user on any row / column and there was NO DELETE policy. 20261216100000 (#2272) goes further:
-- the vote rows are written ONLY by a SECURITY DEFINER trigger on guard_requests (it derives the co-guards in SQL and seeds every OPEN swap /
-- consecutive-DO request), so NO session role may INSERT or DELETE a vote row (privileges revoked; filer_seed_insert and open_request_delete are
-- gone: a session attempt is 42501 whatever the row). What stays here: only the co-guard themself votes (user_id or linked_user_ids), only on an
-- open request, only vote changes (voted_at forced to now() by the column trigger). The derived seeding, the ordering trigger and the type /
-- approval rules are proved in rls_coguard_vote_integrity.test.sql. The requests below are seeded by the trigger with the store co-guards
-- e2, e3, e4; an approved / cancelled fixture is filed pending and decided AFTER its votes exist (decided requests keep their vote history).
-- TWIN RULE: every DENY sits next to an asserted ALLOW twin that differs in exactly one column / fact. A silent RLS filter (UPDATE: 0 rows)
-- is asserted through row counts. Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(49);

insert into auth.users (id, email, aud, role) values
  ('c8c8c8c8-0000-4000-8000-0000000000a1', 'pgtap-cv-admin@pgtap.invalid',    'authenticated', 'authenticated'),
  ('c8c8c8c8-0000-4000-8000-0000000000b1', 'pgtap-cv-filer@pgtap.invalid',    'authenticated', 'authenticated'),
  ('c8c8c8c8-0000-4000-8000-0000000000b2', 'pgtap-cv-other@pgtap.invalid',    'authenticated', 'authenticated'),
  ('c8c8c8c8-0000-4000-8000-0000000000c1', 'pgtap-cv-coguard1@pgtap.invalid', 'authenticated', 'authenticated'),
  ('c8c8c8c8-0000-4000-8000-0000000000c2', 'pgtap-cv-coguard2@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active' where id = 'c8c8c8c8-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['supervisor'], status = 'active'
 where id in ('c8c8c8c8-0000-4000-8000-0000000000b1', 'c8c8c8c8-0000-4000-8000-0000000000b2', 'c8c8c8c8-0000-4000-8000-0000000000c1', 'c8c8c8c8-0000-4000-8000-0000000000c2');

insert into public.clients (id, name) values ('c8c8c8c8-0000-4000-8000-0000000000d1', 'pgTAP CV Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('c8c8c8c8-0000-4000-8000-000000000001', 'pgTAP CV Store',       'NCR', 'Pgtap City', 'c8c8c8c8-0000-4000-8000-0000000000d1', '2025-01-01'),
  ('c8c8c8c8-0000-4000-8000-000000000002', 'pgTAP CV Other Store', 'NCR', 'Pgtap City', 'c8c8c8c8-0000-4000-8000-0000000000d1', '2025-01-01');
-- e1 = the subject guard, e2 = co-guard matched by user_id (c1), e3 = co-guard matched by linked_user_ids (c2), e4 = a co-guard with no login,
-- e5 = a guard of ANOTHER store
insert into public.employees (id, employee_type, status, detachment_id, user_id, linked_user_ids) values
  ('c8c8c8c8-0000-4000-8000-0000000000e1', 'guard', 'on_duty', 'c8c8c8c8-0000-4000-8000-000000000001', null, '{}'::uuid[]),
  ('c8c8c8c8-0000-4000-8000-0000000000e2', 'guard', 'on_duty', 'c8c8c8c8-0000-4000-8000-000000000001', 'c8c8c8c8-0000-4000-8000-0000000000c1', '{}'::uuid[]),
  ('c8c8c8c8-0000-4000-8000-0000000000e3', 'guard', 'on_duty', 'c8c8c8c8-0000-4000-8000-000000000001', null, array['c8c8c8c8-0000-4000-8000-0000000000c2']::uuid[]),
  ('c8c8c8c8-0000-4000-8000-0000000000e4', 'guard', 'on_duty', 'c8c8c8c8-0000-4000-8000-000000000001', null, '{}'::uuid[]),
  ('c8c8c8c8-0000-4000-8000-0000000000e5', 'guard', 'on_duty', 'c8c8c8c8-0000-4000-8000-000000000002', null, '{}'::uuid[]);

create function pg_temp.u(p text) returns uuid language sql immutable as $f$
  select case p when 'adm' then 'c8c8c8c8-0000-4000-8000-0000000000a1' when 'fil' then 'c8c8c8c8-0000-4000-8000-0000000000b1'
                when 'oth' then 'c8c8c8c8-0000-4000-8000-0000000000b2' when 'cg1' then 'c8c8c8c8-0000-4000-8000-0000000000c1'
                when 'cg2' then 'c8c8c8c8-0000-4000-8000-0000000000c2' end::uuid $f$;
create function pg_temp.e(n int) returns uuid language sql immutable as $f$ select ('c8c8c8c8-0000-4000-8000-0000000000e' || n::text)::uuid $f$;
create function pg_temp.q(n int) returns uuid language sql immutable as $f$ select ('f8f8f8f8-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.as_user(p_sub uuid) returns void language sql as $f$ select set_config('request.jwt.claims', '{"sub":"' || p_sub || '","role":"authenticated"}', true) $f$;
-- request n of p_type in p_status filed by p_filer (privileged connection). An OPEN swap / consecutive-DO request carries the three derived votes
-- (e2, e3, e4) from the seed trigger; an approved / cancelled one is filed pending and DECIDED afterwards, so it keeps its votes
create function pg_temp.mkr(n int, p_type text, p_status text, p_filer text) returns void language plpgsql as $f$
begin
  insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted)
  values (pg_temp.q(n), p_type, case when p_status in ('approved', 'cancelled') then 'pending' else p_status end, pg_temp.e(1), pg_temp.u(p_filer), 'c8c8c8c8-0000-4000-8000-000000000001',
          current_date + 20, case when p_type = 'consecutive_day_off' then current_date + 21 else current_date + 20 end, current_date);
  if p_status in ('approved', 'cancelled') then
    update public.guard_requests set status = p_status where id = pg_temp.q(n);
  end if;
end $f$;
-- the statement seeding a vote row
create function pg_temp.seed(n int, p_co int, p_vote text default 'no_response', p_voted_at text default 'null') returns text language sql as $f$
  select format('insert into public.guard_request_coguard_votes (request_id, coguard_id, vote, voted_at) values (%L, %L, %L, %s)', pg_temp.q(n), pg_temp.e(p_co), p_vote, p_voted_at) $f$;
-- rows an UPDATE / DELETE touched (RLS filters silently), under the caller's role
create function pg_temp.upd_rows(n int, p_co int, p_set text) returns int language plpgsql as $f$
declare c int;
begin
  execute format('update public.guard_request_coguard_votes set %s where request_id = %L and coguard_id = %L', p_set, pg_temp.q(n), pg_temp.e(p_co));
  get diagnostics c = row_count; return c;
end $f$;
create function pg_temp.del_rows(n int) returns int language plpgsql as $f$
declare c int;
begin
  delete from public.guard_request_coguard_votes where request_id = pg_temp.q(n);
  get diagnostics c = row_count; return c;
end $f$;
create function pg_temp.vc(n int) returns int language sql as $f$ select count(*)::int from public.guard_request_coguard_votes where request_id = pg_temp.q(n) $f$;

-- requests (every open swap / consecutive-DO request is seeded by the trigger): 1 swap pending · 2 swap approved · 3 swap cancelled · 4 swap flagged ·
-- 5 consecutive pending · 6 vacation leave pending (no votes) · 7 swap pending filed by oth · 8 swap pending (admin delete attempt) · 9 swap approved (admin) ·
-- 10 swap cancelled (admin) · 11 swap pending (co-guard / other-supervisor delete attempts) · 12 swap pending (filer delete attempt; the service_role twin)
select pg_temp.mkr(1, 'swap_day_off', 'pending', 'fil');       select pg_temp.mkr(2, 'swap_day_off', 'approved', 'fil');
select pg_temp.mkr(3, 'swap_day_off', 'cancelled', 'fil');     select pg_temp.mkr(4, 'swap_day_off', 'flagged', 'fil');
select pg_temp.mkr(5, 'consecutive_day_off', 'pending', 'fil'); select pg_temp.mkr(6, 'vacation_leave', 'pending', 'fil');
select pg_temp.mkr(7, 'swap_day_off', 'pending', 'oth');       select pg_temp.mkr(8, 'swap_day_off', 'pending', 'fil');
select pg_temp.mkr(9, 'swap_day_off', 'approved', 'fil');      select pg_temp.mkr(10, 'swap_day_off', 'cancelled', 'fil');
select pg_temp.mkr(11, 'swap_day_off', 'pending', 'fil');      select pg_temp.mkr(12, 'swap_day_off', 'pending', 'fil');

-- ===== shape =======================================================================================================================
select policies_are('public', 'guard_request_coguard_votes', array['scoped_read', 'coguard_vote_update'],
                    'the votes table has exactly scoped_read + coguard_vote_update (authenticated_insert / authenticated_update / filer_seed_insert / open_request_delete are gone)');
select policy_cmd_is('public', 'guard_request_coguard_votes', 'coguard_vote_update', 'UPDATE', 'coguard_vote_update is the UPDATE policy');
select ok(has_table_privilege('authenticated', 'public.guard_request_coguard_votes', 'SELECT') and has_table_privilege('authenticated', 'public.guard_request_coguard_votes', 'UPDATE')
          and not has_table_privilege('authenticated', 'public.guard_request_coguard_votes', 'INSERT') and not has_table_privilege('authenticated', 'public.guard_request_coguard_votes', 'DELETE'),
          'authenticated holds SELECT + UPDATE on the votes table, no INSERT and no DELETE (#2272)');
select is((select count(*)::int from public.guard_request_coguard_votes where request_id = pg_temp.q(1)), 3, 'an open swap request is seeded by the trigger with the three store co-guards (e2, e3, e4; not the subject, not the other store)');
select has_trigger('public', 'guard_request_coguard_votes', 'guard_request_coguard_votes_update_guard', 'the votes table carries the column trigger');
select is((select p.prosecdef from pg_proc p where p.oid = to_regprocedure('public.guard_request_accepts_votes(uuid)')), true, 'the open-state helper is SECURITY DEFINER');
select ok((select 'search_path=""' = any (p.proconfig) from pg_proc p where p.oid = to_regprocedure('public.guard_request_accepts_votes(uuid)')), 'its search_path is pinned empty (h33)');
select ok(has_function_privilege('authenticated', 'public.guard_request_accepts_votes(uuid)', 'execute') and not has_function_privilege('anon', 'public.guard_request_accepts_votes(uuid)', 'execute'),
          'authenticated can call the helper, anon cannot (h28)');
select is((select count(*)::int from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
            where p.oid = to_regprocedure('public.guard_request_accepts_votes(uuid)') and a.grantee = 0), 0, 'PUBLIC holds no EXECUTE on the helper');

-- ===== INSERT: nobody seeds from a session (the trigger seeds; the privilege is revoked, 42501 before any policy or conflict) ========
set local role authenticated;
select pg_temp.as_user(pg_temp.u('fil'));
select throws_ok(pg_temp.seed(5, 4), '42501', null, 'INSERT DENY: the filer seeds a store co-guard on their open consecutive-DO request (the old filer_seed_insert allowed exactly this)');
select throws_ok(pg_temp.seed(4, 4), '42501', null, 'INSERT DENY: the same seed on a FLAGGED swap request');
select throws_ok(pg_temp.seed(5, 5), '42501', null, 'INSERT DENY: a guard of another store');
select throws_ok(pg_temp.seed(5, 1), '42501', null, 'INSERT DENY: the subject guard themself');
select throws_ok(pg_temp.seed(5, 2, 'agree'), '42501', null, 'INSERT DENY: a pre-cast vote (the falsified tally of #2272)');
select throws_ok(pg_temp.seed(5, 3, 'no_response', 'now()'), '42501', null, 'INSERT DENY: voted_at already set');
select throws_ok(pg_temp.seed(2, 4), '42501', null, 'INSERT DENY: the request is APPROVED');
select throws_ok(pg_temp.seed(6, 4), '42501', null, 'INSERT DENY: a vacation-leave request');
select pg_temp.as_user(pg_temp.u('oth'));
select throws_ok(pg_temp.seed(7, 4), '42501', null, 'INSERT DENY: another supervisor seeds on THEIR OWN request 7');
select pg_temp.as_user(pg_temp.u('adm'));
select throws_ok(pg_temp.seed(5, 2), '42501', null, 'INSERT DENY: an admin-tier user');
select pg_temp.as_user(pg_temp.u('cg1'));
select throws_ok(pg_temp.seed(5, 2), '42501', null, 'INSERT DENY: a co-guard');
-- ALLOW twin: service_role keeps the table privilege (it bypasses RLS; no app code inserts votes, e2e fixtures do, as service_role)
reset role;
set local role service_role;
select lives_ok(pg_temp.seed(6, 4), 'INSERT ALLOW twin: service_role inserts the same kind of row (request 6, a vacation leave that the trigger did not seed)');
reset role;
select set_config('request.jwt.claims', '', true);

-- ===== UPDATE: only the co-guard, only vote, only while open ========================================================================
set local role authenticated;
select pg_temp.as_user(pg_temp.u('cg1'));
select is(pg_temp.upd_rows(1, 2, $s$ vote = 'agree' $s$), 1, 'UPDATE ALLOW: the co-guard (matched by user_id) votes on their own row of an open request');
select is((select vote from public.guard_request_coguard_votes where request_id = pg_temp.q(1) and coguard_id = pg_temp.e(2)), 'agree', 'UPDATE ALLOW: ... the vote landed');
select is(pg_temp.upd_rows(1, 3, $s$ vote = 'agree' $s$), 0, 'UPDATE DENY: the same vote on SOMEONE ELSE''S row (twin: their own row) updates 0 rows');
select is(pg_temp.upd_rows(2, 2, $s$ vote = 'agree' $s$), 0, 'UPDATE DENY: their own row on an APPROVED request updates 0 rows (twin: the open request 1)');
select is(pg_temp.upd_rows(3, 2, $s$ vote = 'agree' $s$), 0, 'UPDATE DENY: their own row on a CANCELLED request updates 0 rows (twin: the open request 1)');
select is(pg_temp.upd_rows(4, 2, $s$ vote = 'disagree' $s$), 1, 'UPDATE ALLOW twin: their own row on a FLAGGED request (flagged is open)');
-- voted_at is forced to now(): the caller cannot back-date a vote
select is(pg_temp.upd_rows(11, 2, $s$ vote = 'disagree', voted_at = now() - interval '5 days' $s$), 1, 'UPDATE ALLOW: a vote that also sends a back-dated voted_at is accepted ...');
select is((select voted_at = now() from public.guard_request_coguard_votes where request_id = pg_temp.q(11) and coguard_id = pg_temp.e(2)), true, 'UPDATE: ... and voted_at is now() (the column trigger forces it)');
-- every other column is frozen (the trigger refuses, 42501)
select throws_ok(format($s$ select pg_temp.upd_rows(1, 2, %L) $s$, format('coguard_id = %L', pg_temp.e(4))), '42501', null, 'UPDATE DENY: rewriting coguard_id (twin: the vote change above)');
select throws_ok(format($s$ select pg_temp.upd_rows(1, 2, %L) $s$, format('request_id = %L', pg_temp.q(7))), '42501', null, 'UPDATE DENY: moving the row to another OPEN request (twin: the vote change above)');
select throws_ok(format($s$ select pg_temp.upd_rows(1, 2, %L) $s$, 'notified_at = now() - interval ''3 days'''), '42501', null, 'UPDATE DENY: rewriting notified_at (twin: the vote change above)');
select throws_ok(format($s$ select pg_temp.upd_rows(1, 2, %L) $s$, format('id = %L', gen_random_uuid())), '42501', null, 'UPDATE DENY: rewriting the row id (twin: the vote change above)');
-- the co-guard matched through linked_user_ids (F6)
select pg_temp.as_user(pg_temp.u('cg2'));
select is(pg_temp.upd_rows(1, 3, $s$ vote = 'agree' $s$), 1, 'UPDATE ALLOW: a co-guard matched through linked_user_ids votes on their own row (F6)');
select is(pg_temp.upd_rows(1, 2, $s$ vote = 'disagree' $s$), 0, 'UPDATE DENY: that co-guard on the OTHER co-guard''s row (twin: their own row)');
-- the filer, another supervisor and an admin are not co-guards
select pg_temp.as_user(pg_temp.u('fil'));
select is(pg_temp.upd_rows(1, 2, $s$ vote = 'disagree' $s$), 0, 'UPDATE DENY: the filer casting a vote for a co-guard (twin: the co-guard themself)');
select pg_temp.as_user(pg_temp.u('adm'));
select is(pg_temp.upd_rows(1, 2, $s$ vote = 'disagree' $s$), 0, 'UPDATE DENY: an admin-tier user casting a vote for a co-guard (twin: the co-guard themself)');
-- service_role / the owner (definer functions) are not subject to the column trigger
reset role;
select set_config('request.jwt.claims', '', true);
set local role service_role;
select lives_ok($s$ update public.guard_request_coguard_votes set notified_at = now() - interval '1 day' where request_id = 'f8f8f8f8-0000-4000-8000-000000000001' $s$, 'UPDATE ALLOW: service_role may change a non-vote column (the trigger keys on current_user = authenticated)');
reset role;
select lives_ok($s$ update public.guard_request_coguard_votes set notified_at = now() - interval '2 days' where request_id = 'f8f8f8f8-0000-4000-8000-000000000001' $s$, 'UPDATE ALLOW: the owner / a definer function may change a non-vote column');

-- ===== DELETE: nobody deletes a vote row from a session (the privilege is revoked: 42501 whatever the request) ====================
-- (FAILING FIRST, #2272: before the migration the filer and an admin-tier user deleted the rows of an OPEN request)
set local role authenticated;
select pg_temp.as_user(pg_temp.u('fil'));
select throws_ok(format($s$ select pg_temp.del_rows(%s) $s$, 12), '42501', null, 'DELETE DENY: the filer deletes the votes of their own OPEN swap request');
select throws_ok(format($s$ select pg_temp.del_rows(%s) $s$, 2), '42501', null, 'DELETE DENY: the filer, their APPROVED request');
select throws_ok(format($s$ select pg_temp.del_rows(%s) $s$, 4), '42501', null, 'DELETE DENY: the filer, their FLAGGED request');
select pg_temp.as_user(pg_temp.u('oth'));
select throws_ok(format($s$ select pg_temp.del_rows(%s) $s$, 11), '42501', null, 'DELETE DENY: another supervisor, somebody else''s open request');
select pg_temp.as_user(pg_temp.u('cg1'));
select throws_ok(format($s$ select pg_temp.del_rows(%s) $s$, 11), '42501', null, 'DELETE DENY: a co-guard');
select pg_temp.as_user(pg_temp.u('adm'));
select throws_ok(format($s$ select pg_temp.del_rows(%s) $s$, 8), '42501', null, 'DELETE DENY: an admin-tier user, an OPEN request (the old open_request_delete allowed it)');
select throws_ok(format($s$ select pg_temp.del_rows(%s) $s$, 9), '42501', null, 'DELETE DENY: an admin-tier user, an APPROVED request');
select throws_ok(format($s$ select pg_temp.del_rows(%s) $s$, 10), '42501', null, 'DELETE DENY: an admin-tier user, a CANCELLED request');
reset role;
select set_config('request.jwt.claims', '', true);
select is(pg_temp.vc(2) + pg_temp.vc(3) + pg_temp.vc(8) + pg_temp.vc(9) + pg_temp.vc(10) + pg_temp.vc(11) + pg_temp.vc(12), 21, 'every vote row survived (seven requests x three co-guards)');
-- ALLOW twin: service_role keeps DELETE (it bypasses RLS; the revise re-seed runs inside the DEFINER trigger as the table owner)
set local role service_role;
select is(pg_temp.del_rows(12), 3, 'DELETE ALLOW twin: service_role deletes the three rows of request 12');
reset role;

select * from finish();
rollback;
