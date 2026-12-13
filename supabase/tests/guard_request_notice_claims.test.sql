-- Proof for migration 20270216100000_guard_request_notice_claims: public.guard_request_notice_claims is internal once-only bookkeeping, service_role only.
-- Executed as the real session roles (`set local role`) against the fully replayed schema. Run by `supabase test db`.
--   catalog: RLS on, no policy, PUBLIC / anon / authenticated hold nothing (table or column level); service_role holds exactly SELECT, INSERT (no DELETE)
--   allow  : service_role inserts and reads a claim; a duplicate key is ignored by ON CONFLICT DO NOTHING; guard_request_claim_notices claims + writes
--            the inbox rows in one call, and a second call with the same keys writes no inbox row
--   deny   : authenticated and anon can neither select nor insert (42501 at the grant, not an RLS filter) nor execute the function
-- Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(20);

select ok((select relrowsecurity from pg_class where oid = 'public.guard_request_notice_claims'::regclass), 'RLS is enabled on guard_request_notice_claims');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'guard_request_notice_claims'), 0, 'guard_request_notice_claims has no policy');
select ok(not has_table_privilege('authenticated', 'public.guard_request_notice_claims', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_any_column_privilege('authenticated', 'public.guard_request_notice_claims', 'SELECT, INSERT, UPDATE, REFERENCES'),
          'authenticated holds nothing on guard_request_notice_claims (table or column level)');
select ok(not has_table_privilege('anon', 'public.guard_request_notice_claims', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_any_column_privilege('anon', 'public.guard_request_notice_claims', 'SELECT, INSERT, UPDATE, REFERENCES'),
          'anon holds nothing on guard_request_notice_claims (table or column level)');
select is((select count(*)::int from pg_class c, lateral aclexplode(c.relacl) a where c.oid = 'public.guard_request_notice_claims'::regclass and a.grantee = 0),
          0, 'PUBLIC holds nothing on guard_request_notice_claims');
select ok(has_table_privilege('service_role', 'public.guard_request_notice_claims', 'SELECT')
          and has_table_privilege('service_role', 'public.guard_request_notice_claims', 'INSERT')
          and not has_table_privilege('service_role', 'public.guard_request_notice_claims', 'DELETE, UPDATE, TRUNCATE, REFERENCES, TRIGGER'),
          'service_role has SELECT and INSERT on guard_request_notice_claims and nothing more');
select ok(has_function_privilege('service_role', 'public.guard_request_claim_notices(uuid, jsonb)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.guard_request_claim_notices(uuid, jsonb)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.guard_request_claim_notices(uuid, jsonb)', 'EXECUTE')
          and not exists (select 1 from pg_proc p, lateral aclexplode(p.proacl) a
                          where p.oid = 'public.guard_request_claim_notices(uuid, jsonb)'::regprocedure and a.grantee = 0),
          'guard_request_claim_notices: service_role executes it; anon, authenticated and PUBLIC cannot');
select ok((select not p.prosecdef and exists (select 1 from unnest(p.proconfig) c where c = 'search_path=""')
             from pg_proc p where p.oid = 'public.guard_request_claim_notices(uuid, jsonb)'::regprocedure),
          'guard_request_claim_notices is SECURITY INVOKER with an empty search_path');

-- ---- allow: service_role ----------------------------------------------------------------------------------------------------------------
-- A real guard_requests row needs its whole parent graph; the foreign-key triggers are skipped for this transaction instead (superuser-only setting,
-- applied before the role switch), so the allow cases insert a real row with a synthetic request id. Everything rolls back.
set local session_replication_role = replica;
set local role service_role;
insert into public.guard_request_notice_claims (claim_key, request_id)
  values ('pgtap-event|vote_needed|pgtap-user', '00000000-0000-4000-8000-0000000000a1');
select is((select count(*)::int from public.guard_request_notice_claims where claim_key = 'pgtap-event|vote_needed|pgtap-user'), 1, 'service_role inserts and reads a claim');
with ins as (insert into public.guard_request_notice_claims (claim_key, request_id)
             values ('pgtap-event|vote_needed|pgtap-user', '00000000-0000-4000-8000-0000000000a1')
             on conflict (claim_key) do nothing returning claim_key)
select is((select count(*)::int from ins), 0, 'a repeat of the same claim key inserts nothing (ON CONFLICT DO NOTHING returns no row)');

-- the one-statement claim + inbox insert: two new keys write two inbox rows (returned), the same keys again write none
select is((select count(*)::int from public.guard_request_claim_notices('00000000-0000-4000-8000-0000000000a1', $j$[
             {"claim_key":"pgtap-event-2|vote_needed|u1","recipient_id":"00000000-0000-4000-8000-0000000000b1","kind":"vote_needed","related_request_id":"00000000-0000-4000-8000-0000000000a1","payload":{"event":"filed"}},
             {"claim_key":"pgtap-event-2|request_filed|u2","recipient_id":"00000000-0000-4000-8000-0000000000b2","kind":"request_filed","related_request_id":"00000000-0000-4000-8000-0000000000a1","payload":{"event":"filed"}}
           ]$j$::jsonb)),
          2, 'guard_request_claim_notices writes and returns one inbox row per newly taken claim');
select is((select count(*)::int from public.guard_request_claim_notices('00000000-0000-4000-8000-0000000000a1', $j$[
             {"claim_key":"pgtap-event-2|vote_needed|u1","recipient_id":"00000000-0000-4000-8000-0000000000b1","kind":"vote_needed","related_request_id":"00000000-0000-4000-8000-0000000000a1","payload":{"event":"filed"}},
             {"claim_key":"pgtap-event-2|request_filed|u2","recipient_id":"00000000-0000-4000-8000-0000000000b2","kind":"request_filed","related_request_id":"00000000-0000-4000-8000-0000000000a1","payload":{"event":"filed"}}
           ]$j$::jsonb)),
          0, 'a second call with the same claim keys writes no inbox row');
select is((select count(*)::int from public.notifications where related_request_id = '00000000-0000-4000-8000-0000000000a1'), 2,
          'only the first call left inbox rows behind');
-- one claim key repeated inside one p_rows writes one inbox row (one claim, one notice)
select is((select count(*)::int from public.guard_request_claim_notices('00000000-0000-4000-8000-0000000000a1', $j$[
             {"claim_key":"pgtap-event-3|vote_needed|u3","recipient_id":"00000000-0000-4000-8000-0000000000b3","kind":"vote_needed","related_request_id":"00000000-0000-4000-8000-0000000000a1","payload":{"event":"filed"}},
             {"claim_key":"pgtap-event-3|vote_needed|u3","recipient_id":"00000000-0000-4000-8000-0000000000b3","kind":"vote_needed","related_request_id":"00000000-0000-4000-8000-0000000000a1","payload":{"event":"filed"}}
           ]$j$::jsonb)),
          1, 'a claim key repeated within one call writes a single inbox row');
reset role;

-- ---- deny: session roles ------------------------------------------------------------------------------------------------------------------
set local role authenticated;
select throws_ok($$ select 1 from public.guard_request_notice_claims $$, '42501', null, 'authenticated cannot select from guard_request_notice_claims');
select throws_ok($$ insert into public.guard_request_notice_claims (claim_key, request_id) values ('x', gen_random_uuid()) $$,
                 '42501', null, 'authenticated cannot insert into guard_request_notice_claims');
select throws_ok($$ select * from public.guard_request_claim_notices(gen_random_uuid(), '[]'::jsonb) $$,
                 '42501', null, 'authenticated cannot execute guard_request_claim_notices');
reset role;
set local role anon;
select throws_ok($$ select 1 from public.guard_request_notice_claims $$, '42501', null, 'anon cannot select from guard_request_notice_claims');
select throws_ok($$ insert into public.guard_request_notice_claims (claim_key, request_id) values ('x', gen_random_uuid()) $$,
                 '42501', null, 'anon cannot insert into guard_request_notice_claims');
select throws_ok($$ select * from public.guard_request_claim_notices(gen_random_uuid(), '[]'::jsonb) $$,
                 '42501', null, 'anon cannot execute guard_request_claim_notices');
reset role;

select * from finish();
rollback;
