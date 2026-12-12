-- RLS proof for public.detachment_shift_change_requests (the SA -> admin shift-time approval queue), executed as the real
-- session roles (`set local role` + request.jwt.claims), never as the privileged connection. Run by `supabase test db`
-- (scripts/verify.mjs `db` step; CI's replay job can run the same command after `db reset`).
--
-- Policies under test (supabase/migrations/20260514004000_detachment_shift_change_requests.sql):
--   select  sa_or_admin_select : requested_by = auth.uid()  OR  the caller's profile has the 'admin' role
--   insert  sa_or_admin_insert : requested_by = auth.uid()  AND (admin  OR  the caller is the detachment's Security Assistant)
--   update  admin_update       : admin only
--   delete  (none)             : authenticated holds the DELETE grant, so RLS alone must refuse it
--   anon                       : holds no grant at all
--
-- Synthetic fixtures only (random-looking UUIDs, .invalid addresses); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(14);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
-- handle_new_user() creates each profile; no employee matches these addresses, so the roles below are set by hand.
insert into auth.users (id, email, aud, role) values
  ('a0a0a0a0-0000-4000-8000-0000000000a1', 'pgtap-admin@pgtap.invalid',  'authenticated', 'authenticated'),
  ('a0a0a0a0-0000-4000-8000-0000000000b1', 'pgtap-sa-b@pgtap.invalid',   'authenticated', 'authenticated'),
  ('a0a0a0a0-0000-4000-8000-0000000000c1', 'pgtap-other-c@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'],        status = 'active' where id = 'a0a0a0a0-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['guard', 'sa'],  status = 'active' where id = 'a0a0a0a0-0000-4000-8000-0000000000b1';
update public.profiles set roles = array['guard', 'sa'],  status = 'active' where id = 'a0a0a0a0-0000-4000-8000-0000000000c1';

insert into public.detachments (id, name, area, city)
values ('d0d0d0d0-0000-4000-8000-000000000001', 'pgTAP RLS detachment', 'NCR', 'Pgtap City');

-- B's and C's pending requests (B and C are NOT linked to the detachment as its Security Assistant).
insert into public.detachment_shift_change_requests (id, detachment_id, shift, proof_url, requested_by)
values ('e0e0e0e0-0000-4000-8000-0000000000b1', 'd0d0d0d0-0000-4000-8000-000000000001', 'ds', 'pgtap://proof-b', 'a0a0a0a0-0000-4000-8000-0000000000b1'),
       ('e0e0e0e0-0000-4000-8000-0000000000c1', 'd0d0d0d0-0000-4000-8000-000000000001', 'ns', 'pgtap://proof-c', 'a0a0a0a0-0000-4000-8000-0000000000c1');

select is(
  (select relrowsecurity from pg_class where oid = 'public.detachment_shift_change_requests'::regclass),
  true, 'row level security is enabled on detachment_shift_change_requests'
);

-- ---- ALLOWED: the admin ----------------------------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a0a0a0a0-0000-4000-8000-0000000000a1","role":"authenticated"}', true);

select results_eq(
  $$ select id from public.detachment_shift_change_requests where detachment_id = 'd0d0d0d0-0000-4000-8000-000000000001' order by id $$,
  $$ values ('e0e0e0e0-0000-4000-8000-0000000000b1'::uuid), ('e0e0e0e0-0000-4000-8000-0000000000c1'::uuid) $$,
  'admin sees every request'
);
select results_eq(
  $$ with u as (update public.detachment_shift_change_requests set status = 'approved'
                 where id = 'e0e0e0e0-0000-4000-8000-0000000000c1' returning id) select id from u $$,
  $$ values ('e0e0e0e0-0000-4000-8000-0000000000c1'::uuid) $$,
  'admin can review (update) someone else''s request'
);
select lives_ok(
  $$ insert into public.detachment_shift_change_requests (detachment_id, shift, proof_url, requested_by)
     values ('d0d0d0d0-0000-4000-8000-000000000001', 'ds', 'pgtap://proof-admin', 'a0a0a0a0-0000-4000-8000-0000000000a1') $$,
  'admin can file a request in their own name'
);
select throws_ok(
  $$ insert into public.detachment_shift_change_requests (detachment_id, shift, proof_url, requested_by)
     values ('d0d0d0d0-0000-4000-8000-000000000001', 'ds', 'pgtap://forged', 'a0a0a0a0-0000-4000-8000-0000000000b1') $$,
  '42501', null, 'even the admin cannot file a request in someone else''s name'
);
select results_eq(
  $$ with d as (delete from public.detachment_shift_change_requests
                 where id = 'e0e0e0e0-0000-4000-8000-0000000000b1' returning id) select count(*)::int from d $$,
  $$ values (0) $$,
  'nobody can delete: the DELETE grant exists but no policy admits it'
);

-- ---- DENIED: a non-admin who is not the detachment's Security Assistant (B) ------------------------------------------
select set_config('request.jwt.claims', '{"sub":"a0a0a0a0-0000-4000-8000-0000000000b1","role":"authenticated"}', true);

select results_eq(
  $$ select id from public.detachment_shift_change_requests where detachment_id = 'd0d0d0d0-0000-4000-8000-000000000001' order by id $$,
  $$ values ('e0e0e0e0-0000-4000-8000-0000000000b1'::uuid) $$,
  'a non-admin sees only the requests they filed themselves'
);
select is_empty(
  $$ select 1 from public.detachment_shift_change_requests where id = 'e0e0e0e0-0000-4000-8000-0000000000c1' $$,
  'a non-admin cannot read another user''s request'
);
select results_eq(
  $$ with u as (update public.detachment_shift_change_requests set status = 'approved'
                 where id = 'e0e0e0e0-0000-4000-8000-0000000000b1' returning id) select count(*)::int from u $$,
  $$ values (0) $$,
  'a non-admin cannot approve even their own request (update is admin-only)'
);
select throws_ok(
  $$ insert into public.detachment_shift_change_requests (detachment_id, shift, proof_url, requested_by)
     values ('d0d0d0d0-0000-4000-8000-000000000001', 'ds', 'pgtap://forged', 'a0a0a0a0-0000-4000-8000-0000000000c1') $$,
  '42501', null, 'a non-admin cannot file a request in someone else''s name'
);
select throws_ok(
  $$ insert into public.detachment_shift_change_requests (detachment_id, shift, proof_url, requested_by)
     values ('d0d0d0d0-0000-4000-8000-000000000001', 'ds', 'pgtap://not-my-detachment', 'a0a0a0a0-0000-4000-8000-0000000000b1') $$,
  '42501', null, 'a non-admin who is not the detachment''s Security Assistant cannot file a request for it'
);

-- ---- DENIED: anonymous -----------------------------------------------------------------------------------------------
reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);

select throws_ok(
  $$ select 1 from public.detachment_shift_change_requests $$,
  '42501', null, 'anon cannot read the table (no grant, so it errors rather than returning rows)'
);
select throws_ok(
  $$ insert into public.detachment_shift_change_requests (detachment_id, shift, proof_url, requested_by)
     values ('d0d0d0d0-0000-4000-8000-000000000001', 'ds', 'pgtap://anon', 'a0a0a0a0-0000-4000-8000-0000000000a1') $$,
  '42501', null, 'anon cannot insert'
);

-- ---- the denied writes really changed nothing (read back as the privileged connection) ------------------------------
reset role;
select results_eq(
  $$ select proof_url, status from public.detachment_shift_change_requests where proof_url like 'pgtap://proof-%' order by proof_url $$,
  $$ values ('pgtap://proof-admin'::text, 'pending'::text),
            ('pgtap://proof-b'::text,     'pending'::text),
            ('pgtap://proof-c'::text,     'approved'::text) $$,
  'state afterwards: B pending (not deleted, not approved), C approved by the admin, plus only the admins own new request'
);

select * from finish();
rollback;
