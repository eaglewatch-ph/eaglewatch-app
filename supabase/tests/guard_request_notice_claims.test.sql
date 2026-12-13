-- Proof for migration 20270216100000_guard_request_notice_claims: public.guard_request_notice_claims is internal once-only bookkeeping, service_role only.
-- Executed as the real session roles (`set local role`) against the fully replayed schema. Run by `supabase test db`.
--   catalog: RLS on, no policy, PUBLIC / anon / authenticated hold nothing (table or column level); service_role holds exactly SELECT, INSERT, DELETE
--   allow  : service_role inserts, reads and deletes a claim; a duplicate key is ignored by ON CONFLICT DO NOTHING
--   deny   : authenticated and anon can neither select nor insert (42501 at the grant, not an RLS filter)
-- Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(13);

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
          and has_table_privilege('service_role', 'public.guard_request_notice_claims', 'DELETE')
          and not has_table_privilege('service_role', 'public.guard_request_notice_claims', 'UPDATE, TRUNCATE, REFERENCES, TRIGGER'),
          'service_role has SELECT, INSERT and DELETE on guard_request_notice_claims and nothing more');

-- ---- allow: service_role ----------------------------------------------------------------------------------------------------------------
-- A real guard_requests row needs its whole parent graph; the foreign-key triggers are skipped for this transaction instead (superuser-only setting,
-- applied before the role switch), so the allow cases insert a real row with a synthetic request id. Everything rolls back.
set local session_replication_role = replica;
set local role service_role;
insert into public.guard_request_notice_claims (claim_key, request_id)
  values ('pgtap-event|vote_needed|pgtap-user', '00000000-0000-4000-8000-0000000000a1');
select is((select count(*)::int from public.guard_request_notice_claims where claim_key = 'pgtap-event|vote_needed|pgtap-user'), 1, 'service_role inserts and reads a claim');
select is((with ins as (insert into public.guard_request_notice_claims (claim_key, request_id)
                        values ('pgtap-event|vote_needed|pgtap-user', '00000000-0000-4000-8000-0000000000a1')
                        on conflict (claim_key) do nothing returning claim_key) select count(*)::int from ins),
          0, 'a repeat of the same claim key inserts nothing (ON CONFLICT DO NOTHING returns no row)');
delete from public.guard_request_notice_claims where claim_key = 'pgtap-event|vote_needed|pgtap-user';
select is((select count(*)::int from public.guard_request_notice_claims where claim_key = 'pgtap-event|vote_needed|pgtap-user'), 0, 'service_role deletes a claim');
reset role;

-- ---- deny: session roles ------------------------------------------------------------------------------------------------------------------
set local role authenticated;
select throws_ok($$ select 1 from public.guard_request_notice_claims $$, '42501', null, 'authenticated cannot select from guard_request_notice_claims');
select throws_ok($$ insert into public.guard_request_notice_claims (claim_key, request_id) values ('x', gen_random_uuid()) $$,
                 '42501', null, 'authenticated cannot insert into guard_request_notice_claims');
reset role;
set local role anon;
select throws_ok($$ select 1 from public.guard_request_notice_claims $$, '42501', null, 'anon cannot select from guard_request_notice_claims');
select throws_ok($$ insert into public.guard_request_notice_claims (claim_key, request_id) values ('x', gen_random_uuid()) $$,
                 '42501', null, 'anon cannot insert into guard_request_notice_claims');
reset role;

select * from finish();
rollback;
