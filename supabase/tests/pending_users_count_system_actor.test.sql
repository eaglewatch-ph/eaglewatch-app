-- Proof for 20270104100100_pending_users_count_skip_system_actor.sql, run by `supabase test db`.
--
-- Under test: public.pending_users_count() (SECURITY DEFINER, service_role-only EXECUTE), the admin sidebar's "Manage Users" badge.
-- Failure caught: the seeded non-login system actor (00000000-0000-0000-0000-0000000005a5, lib/system-actor.ts) is a non-admin profile
-- linked to no employee, so the badge showed 1 with nobody pending. Over-exclusion guard: a real unlinked sign-up must still count.
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(6);

-- Isolate from whatever else the replayed database holds: every profile except the system actor becomes an admin, which the count skips.
-- (Rolled back with the transaction.)
update public.profiles set roles = array['admin']::text[] where id <> '00000000-0000-0000-0000-0000000005a5'::uuid and not public.has_admin_tier_role(roles);

select is((select count(*)::int from public.profiles where id = '00000000-0000-0000-0000-0000000005a5'::uuid and not (roles @> array['admin']::text[])),
          1, 'precondition: the system actor is a non-admin profile');

-- ===== allow: service_role =====================================================================================================
set local role service_role;
select is(public.pending_users_count(), 0, 'only the system actor is unlinked and non-admin: the badge count is 0');
reset role;

-- a real, unlinked, non-admin sign-up is still counted
insert into auth.users (id, email, aud, role) values ('c5c5c5c5-0000-4000-8000-000000000001', 'pgtap-puc-1@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set status = 'pending', roles = array['guard']::text[] where id = 'c5c5c5c5-0000-4000-8000-000000000001';
set local role service_role;
select is(public.pending_users_count(), 1, 'a real unlinked non-admin sign-up is counted (the system actor is not)');
reset role;

-- once linked to an employee it drops out of the count
insert into public.employees (id, employee_type, status, guard_code, user_id)
values ('c6c6c6c6-0000-4000-8000-000000000001', 'guard', 'on_duty', 'PGT-PUC-1', 'c5c5c5c5-0000-4000-8000-000000000001');
set local role service_role;
select is(public.pending_users_count(), 0, 'a linked sign-up is not counted');
reset role;

-- ===== deny ====================================================================================================================
select ok(not has_function_privilege('anon', 'public.pending_users_count()', 'execute')
          and not has_function_privilege('authenticated', 'public.pending_users_count()', 'execute')
          and has_function_privilege('service_role', 'public.pending_users_count()', 'execute'),
          'EXECUTE: service_role only (anon and authenticated have none)');

set local role authenticated;
select throws_ok($$ select public.pending_users_count() $$, '42501', null, 'an authenticated caller is refused');
reset role;

select * from finish();
rollback;
